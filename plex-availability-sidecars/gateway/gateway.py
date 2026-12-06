#!/usr/bin/env python3
"""Fixed-template, read-only Plex gateway.

NOT a reverse proxy. Clients never supply a path or query to Plex. It accepts exactly four
request shapes, matched with fullmatch against the RAW request line (nothing is URL-decoded or
normalised), and builds the upstream URL itself from validated integers:

    GET /healthz
    GET /identity
    GET /sections
    GET /sections/<digits>/all?start=<digits>&size=<digits>

Upstream requests are always the literal method GET, to one configured host:port, over fully
verified TLS, with a fixed header set. No client header is forwarded. Redirects are never followed.
This file is the only code that ever sees the Plex token.
"""
import http.client
import http.server
import os
import re
import socket
import socketserver
import ssl
import sys
import threading
import time

PLEX_HOST = os.environ.get("PLEX_DIRECT_HOST", "")
# Where to open the TCP connection. Defaults to PLEX_HOST. Set it to the relay's service name when the network
# cannot resolve the plex.direct name. TLS is still verified against PLEX_HOST, never against this name.
CONNECT_HOST = os.environ.get("PLEX_CONNECT_HOST") or PLEX_HOST
PLEX_PORT = int(os.environ.get("PLEX_PORT", "32400"))
TOKEN_FILE = os.environ.get("PLEX_TOKEN_FILE", "/secrets/plex_token")
CA_FILE = os.environ.get("PLEX_CA_FILE") or None
LISTEN_HOST = os.environ.get("GATEWAY_LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("GATEWAY_LISTEN_PORT", "8080"))
UPSTREAM_TIMEOUT = float(os.environ.get("UPSTREAM_TIMEOUT", "20"))
MAX_BODY = int(os.environ.get("MAX_BODY_BYTES", str(32 * 1024 * 1024)))
MAX_PAGE = 500
MAX_START = 10_000_000
MAX_TARGET_LEN = 128

ROUTE_HEALTH = re.compile(r"/healthz")
ROUTE_IDENTITY = re.compile(r"/identity")
ROUTE_SECTIONS = re.compile(r"/sections")
ROUTE_ITEMS = re.compile(r"/sections/([0-9]{1,6})/all\?start=([0-9]{1,8})&size=([0-9]{1,4})")
TOKEN_RE = re.compile(r"[A-Za-z0-9_\-]{10,80}")

_slots = threading.BoundedSemaphore(2)


def log(msg):
    # Never log client paths, headers, tokens or upstream bodies.
    sys.stderr.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), msg))
    sys.stderr.flush()


def read_token():
    try:
        with open(TOKEN_FILE, "r", encoding="ascii") as fh:
            tok = fh.read().strip()
    except (OSError, UnicodeDecodeError):
        return None
    return tok if TOKEN_RE.fullmatch(tok) else None


def tls_context():
    ctx = ssl.create_default_context(cafile=CA_FILE)  # CERT_REQUIRED + hostname check
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname
    return ctx


class PlexConnection(http.client.HTTPSConnection):
    """Connects to CONNECT_HOST but verifies the certificate and sends SNI/Host for PLEX_HOST."""

    def connect(self):
        sock = socket.create_connection((CONNECT_HOST, self.port), self.timeout)
        try:
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
        except Exception:
            sock.close()
            raise


def map_target(target):
    """Return (upstream_path, needs_token) or (None, reason)."""
    if len(target) > MAX_TARGET_LEN or not target.isascii():
        return None, "bad_target"
    if ROUTE_IDENTITY.fullmatch(target):
        return "/identity", False
    if ROUTE_SECTIONS.fullmatch(target):
        return "/library/sections", True
    m = ROUTE_ITEMS.fullmatch(target)
    if m:
        section, start, size = (int(g) for g in m.groups())
        if not (1 <= size <= MAX_PAGE) or start > MAX_START:
            return None, "bad_range"
        return ("/library/sections/%d/all?includeGuids=1"
                "&X-Plex-Container-Start=%d&X-Plex-Container-Size=%d" % (section, start, size)), True
    return None, "not_allowed"


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "plex-gw"
    sys_version = ""
    protocol_version = "HTTP/1.0"

    def log_message(self, *a):
        pass

    def _reply(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _err(self, code, reason):
        self._reply(code, ('{"error":"%s"}' % reason).encode())

    def _deny_method(self):
        self._err(405, "method_not_allowed")

    do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = do_TRACE = do_CONNECT = _deny_method

    def do_GET(self):
        if self.headers.get("Content-Length") not in (None, "0") or self.headers.get("Transfer-Encoding"):
            return self._err(400, "body_not_allowed")
        # http.server rewrites a leading '//' in self.path, so match the ORIGINAL request line.
        words = self.requestline.split(" ")
        if len(words) != 3 or words[0] != "GET":
            return self._err(400, "bad_request_line")
        target = words[1]
        if ROUTE_HEALTH.fullmatch(target):
            return self._reply(200, b'{"ok":true}')
        upstream_path, info = map_target(target)
        if upstream_path is None:
            log("rejected reason=%s" % info)
            return self._err(403 if info == "not_allowed" else 400, info)
        headers = {
            "Accept": "application/json",
            "X-Plex-Client-Identifier": "plex-availability-gateway",
            "X-Plex-Product": "Plex Availability Gateway",
            "X-Plex-Version": "1",
        }
        if info:  # needs token
            tok = read_token()
            if tok is None:
                log("token unavailable")
                return self._err(503, "token_unavailable")
            headers["X-Plex-Token"] = tok
        if not _slots.acquire(blocking=False):
            return self._err(429, "busy")
        try:
            self._forward(upstream_path, headers)
        finally:
            _slots.release()

    def _forward(self, upstream_path, headers):
        t0 = time.time()
        conn = None
        try:
            conn = PlexConnection(PLEX_HOST, PLEX_PORT, timeout=UPSTREAM_TIMEOUT, context=tls_context())
            conn.request("GET", upstream_path, headers=headers)  # literal method, never client-chosen
            resp = conn.getresponse()
            if resp.status != 200:
                log("upstream status=%d" % resp.status)  # 3xx lands here: redirects refused
                return self._err(502, "upstream_status_%d" % resp.status)
            if not (resp.getheader("Content-Type") or "").lower().startswith("application/json"):
                return self._err(502, "upstream_not_json")
            body = resp.read(MAX_BODY + 1)
            if len(body) > MAX_BODY:
                return self._err(502, "upstream_too_large")
            self._reply(200, body)
            log("ok ms=%d bytes=%d" % ((time.time() - t0) * 1000, len(body)))
        except ssl.SSLError:
            log("upstream tls verification failed")
            self._err(502, "upstream_tls")
        except (OSError, http.client.HTTPException):
            log("upstream unreachable")
            self._err(502, "upstream_unreachable")
        finally:
            if conn is not None:
                conn.close()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 8


def main():
    if not PLEX_HOST or "/" in PLEX_HOST or ":" in PLEX_HOST:
        sys.exit("PLEX_DIRECT_HOST must be a bare hostname")
    if "/" in CONNECT_HOST or ":" in CONNECT_HOST:
        sys.exit("PLEX_CONNECT_HOST must be a bare hostname")
    srv = Server((LISTEN_HOST, LISTEN_PORT), Handler)
    log("listening on %s:%d upstream=%s:%d" % (LISTEN_HOST, LISTEN_PORT, PLEX_HOST, PLEX_PORT))
    srv.serve_forever()


if __name__ == "__main__":
    main()
