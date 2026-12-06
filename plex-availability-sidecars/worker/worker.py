#!/usr/bin/env python3
"""Plex availability worker.

Holds NO Plex token and NO Pulsarr admin credential. It can only GET the gateway's fixed routes
and POST to one Pulsarr ingest URL using a scoped, write-only secret. All title-level logic
(movies and shows only; seasons/episodes are never requested) lives here, outside Pulsarr.
"""
import hashlib
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.request

GATEWAY_URL = os.environ.get("GATEWAY_URL", "http://plex-gateway:8080").rstrip("/")
INGEST_URL = os.environ.get("PULSARR_INGEST_URL", "http://pulsarr:3003/v1/plex-availability/ingest")
INGEST_SECRET_FILE = os.environ.get("INGEST_SECRET_FILE", "/ingest-secret/ingest_secret")
MODE = os.environ.get("WORKER_MODE", "report-only")  # report-only | push
INTERVAL = int(os.environ.get("SYNC_INTERVAL_SECONDS", "300"))
JITTER = int(os.environ.get("SYNC_JITTER_SECONDS", "15"))
FULL_RECONCILE = int(os.environ.get("FULL_RECONCILE_SECONDS", "3600"))
PAGE_SIZE = int(os.environ.get("PAGE_SIZE", "200"))
MACHINE_ID = os.environ.get("EXPECTED_MACHINE_ID", "")
ALLOW_SECTIONS = {s for s in os.environ.get("SECTION_ALLOWLIST", "").split(",") if s.strip()}
DROP_GUARD = float(os.environ.get("WORKER_DROP_GUARD", "0.7"))
HTTP_TIMEOUT = float(os.environ.get("HTTP_TIMEOUT", "60"))
SCHEMA = 1

_LEGACY = {
    "com.plexapp.agents.imdb": "imdb",
    "com.plexapp.agents.themoviedb": "tmdb",
    "com.plexapp.agents.thetvdb": "tvdb",
}
_EXT = re.compile(r"(tmdb|tvdb|imdb)://([A-Za-z0-9]+)")
_LEGACY_RE = re.compile(r"(com\.plexapp\.agents\.(?:imdb|themoviedb|thetvdb))://([A-Za-z0-9]+)(?:/[0-9/]+)?(?:\?.*)?")
_PLEX = re.compile(r"plex://(?:movie|show)/([0-9a-f]{24})")


def log(msg):
    sys.stderr.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), msg))
    sys.stderr.flush()


class CycleError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def normalize_guid(raw):
    """Return (kind, value) for a Plex guid, or None if it is not a usable id."""
    if not isinstance(raw, str):
        return None
    raw = raw.strip()
    m = _EXT.fullmatch(raw)
    if m:
        kind, val = m.groups()
    else:
        m = _LEGACY_RE.fullmatch(raw)
        if m:
            kind, val = _LEGACY[m.group(1)], m.group(2)
        else:
            m = _PLEX.fullmatch(raw)
            return ("plex", m.group(1)) if m else None
    if kind == "imdb":
        v = val.lower()
        return ("imdb", v) if re.fullmatch(r"tt[0-9]{5,10}", v) else None
    return (kind, str(int(val))) if val.isdigit() else None


def item_ids(meta):
    ids = {}
    guids = [meta.get("guid")] + [g.get("id") for g in (meta.get("Guid") or []) if isinstance(g, dict)]
    for g in guids:
        n = normalize_guid(g)
        if n:
            ids.setdefault(n[0], n[1])
    return ids


def gw_get(path):
    req = urllib.request.Request(GATEWAY_URL + path, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise CycleError("gateway_http_%d" % e.code)
    except (urllib.error.URLError, OSError, TimeoutError):
        raise CycleError("gateway_unreachable")
    except ValueError:
        raise CycleError("gateway_bad_json")


def list_sections():
    mc = gw_get("/sections").get("MediaContainer", {})
    out = []
    for d in mc.get("Directory", []) or []:
        if d.get("type") in ("movie", "show") and re.fullmatch(r"[0-9]{1,6}", str(d.get("key", ""))):
            if ALLOW_SECTIONS and str(d["key"]) not in ALLOW_SECTIONS:
                continue
            out.append({"id": str(d["key"]), "type": d["type"], "title": str(d.get("title", ""))[:80],
                        "sig": (d.get("updatedAt"), d.get("scannedAt"), d.get("contentChangedAt"))})
    return out


def fetch_section(sec):
    """Page through one section. Returns (items, complete): complete means every entry Plex
    reported (totalSize) was received."""
    items, start, total, seen = [], 0, None, 0
    while True:
        mc = gw_get("/sections/%s/all?start=%d&size=%d" % (sec["id"], start, PAGE_SIZE)).get("MediaContainer", {})
        page = mc.get("Metadata", []) or []
        total = mc.get("totalSize", total)
        seen += len(page)
        items.extend(m for m in page if m.get("type") == sec["type"])  # collections etc. ignored
        start += PAGE_SIZE
        if len(page) < PAGE_SIZE or (total is not None and start >= total):
            break
    return items, (total is None or seen >= total)


class State:
    def __init__(self):
        self.cache = {}
        self.last_hash = None
        self.last_count = 0


def build_snapshot(state, now=None):
    now = now or time.time()
    if MACHINE_ID:
        ident = gw_get("/identity").get("MediaContainer", {})
        if ident.get("machineIdentifier") != MACHINE_ID:
            raise CycleError("wrong_server")
    sections = list_sections()
    if not sections:
        raise CycleError("no_sections")
    items, secmeta, no_ids = [], [], 0
    for sec in sections:
        c = state.cache.get(sec["id"])
        sig_known = all(v is not None for v in sec["sig"])
        fresh = c and sig_known and c["sig"] == sec["sig"] and (now - c["fetched"]) < FULL_RECONCILE
        if fresh:
            metas = c["items"]
        else:
            metas, complete = fetch_section(sec)
            if not complete:
                raise CycleError("incomplete_section")
            state.cache[sec["id"]] = {"sig": sec["sig"], "items": metas, "fetched": now}
        for m in metas:
            ids = item_ids(m)
            if not ids:
                no_ids += 1
                continue
            items.append({"ref": str(m.get("ratingKey", "")) + "@" + sec["id"], "type": sec["type"], "ids": ids,
                          "title": str(m.get("title", ""))[:120]})
        secmeta.append({"id": sec["id"], "type": sec["type"], "title": sec["title"], "itemCount": len(metas)})
    items.sort(key=lambda i: i["ref"])
    digest = hashlib.sha256(json.dumps(items, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if state.last_count >= 20 and len(items) < state.last_count * DROP_GUARD:
        raise CycleError("suspect_drop")
    return {"schema": SCHEMA, "kind": "snapshot", "complete": True, "contentHash": digest,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
            "sections": secmeta, "items": items, "noIdentifierItems": no_ids}


def read_secret():
    try:
        with open(INGEST_SECRET_FILE, "r", encoding="ascii") as fh:
            s = fh.read().strip()
    except (OSError, UnicodeDecodeError):
        raise CycleError("ingest_secret_missing")
    if not re.fullmatch(r"[A-Za-z0-9_\-]{32,128}", s):
        raise CycleError("ingest_secret_invalid")
    return s


def post_ingest(payload):
    data = json.dumps(payload, separators=(",", ":")).encode()
    req = urllib.request.Request(INGEST_URL, data=data, method="POST", headers={
        "Content-Type": "application/json", "X-Availability-Secret": read_secret()})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except (urllib.error.URLError, OSError, TimeoutError):
        raise CycleError("pulsarr_unreachable")


def report(snapshot):
    kinds, seen, dup = {}, {}, 0
    for i in snapshot["items"]:
        for k, v in i["ids"].items():
            kinds[k] = kinds.get(k, 0) + 1
            key = (i["type"], k, v)
            if key in seen:
                dup += 1
            seen[key] = 1
    return {"movies": sum(1 for i in snapshot["items"] if i["type"] == "movie"),
            "shows": sum(1 for i in snapshot["items"] if i["type"] == "show"),
            "noIdentifierItems": snapshot["noIdentifierItems"], "duplicateIdentifiers": dup,
            "identifierCoverage": kinds, "sections": snapshot["sections"], "contentHash": snapshot["contentHash"]}


def run_cycle(state):
    try:
        snap = build_snapshot(state)
    except CycleError as e:
        log("cycle failed: %s" % e.code)
        if MODE == "push":
            try:
                post_ingest({"schema": SCHEMA, "kind": "failure", "error": e.code})
            except CycleError:
                pass
        return False
    if MODE != "push":
        print(json.dumps(report(snap), indent=2))
        return True
    try:
        if snap["contentHash"] == state.last_hash:
            code, body = post_ingest({"schema": SCHEMA, "kind": "heartbeat", "contentHash": snap["contentHash"]})
            if code == 409:
                code, body = post_ingest(snap)
        else:
            code, body = post_ingest(snap)
        if code == 200:
            state.last_hash, state.last_count = snap["contentHash"], len(snap["items"])
            log("ingest ok items=%d" % len(snap["items"]))
            return True
        log("ingest rejected code=%d reason=%s" % (code, str(body.get("error", ""))[:40]))
    except CycleError as e:
        log("cycle failed: %s" % e.code)
    return False


def main():
    state = State()
    once = "--once" in sys.argv
    while True:
        run_cycle(state)
        if once:
            return
        time.sleep(INTERVAL + random.uniform(0, JITTER))


if __name__ == "__main__":
    main()
