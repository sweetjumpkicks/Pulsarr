# Plex availability for Pulsarr

Adds an additive "On Plex / Not on Plex / Unverified" signal to Pulsarr. It never changes request status, history, timestamps or
notifications, never writes to Plex, never touches Radarr/Sonarr, never mounts media, never touches NOMAD.

STATUS: the Pulsarr patch is written (`pulsarr-patch/plexavail-v1.2.0.patch`, on the fork branch `sweetjumpkicks/Pulsarr:plex-availability`),
passes upstream CI (lint, typecheck, full test suite, build) and a CI check that the original image still starts on a data volume the patched
image has used. Both images are published by digest and pinned in `compose/`. NOTHING is installed on the server yet. Every production step
below needs your explicit approval.

```
Plex <-TLS verified- plex-relay <- gw-net(internal) <- plex-gateway   <- gw-net <- plex-worker
 (192.168.20.100)    one host:port      no route out       token holder                no token, no route out
                                                                                        |  avail-link (internal)
                                                                                        v  scoped secret, one URL
                                                                   Pulsarr (patched): passive ingest + 2 additive tables + UI
```

Why three small containers: the gateway and worker stay separate so the process holding the Plex token has no logic that reads or forwards
client input, and the process talking to Pulsarr has no Plex credential. The forwarder exists only because there is no host firewall yet; it
holds no secret and is pinned to one destination. With a host firewall it can be removed (two containers). Merging gateway and worker
would put the token and the logic in one process, which fails the independent-enforcement requirement.

## Layout
`gateway/` `worker/` Python stdlib sidecars. `pulsarr-patch/` TypeScript logic + tests. `compose/` sidecar stack and the Pulsarr diff.
`scripts/` read-only verification, fingerprint, digest pinning. `docs/` security model, Plex account setup, Pulsarr binding spec,
`skipIfExistsOnPlex` explanation. `.github/workflows/build.yml` build template (unpinned, unused).

## Tests: `sh run_tests.sh` (needs python3, openssl, node 22.5+). Last run: 50 Python + 17 TypeScript, all passing.
- `test_gateway.py` (17): allowed shapes, 31 hostile targets, all non-GET methods, override/credential headers, bodies, redirects, non-JSON,
  oversize, wrong CA / default trust store / hostname mismatch (token never sent), token never in responses or logs.
- `test_worker.py` (22): worker + real gateway + TLS mock Plex + mock ingest: normalisation, show-level only, pagination, change detection,
  heartbeat, forced full reconcile, Pulsarr restart, Plex down, gateway down, Pulsarr down, incomplete data, mass-drop guard, missing secret.
- `test_compose.py` (11): hardening, no socket/privileged/ports/mounts, single egress holder, credential scoping, digest pinning.
- `availability.test.ts` (17, real SQLite): matching, conflicts, unknown/stale rules, counter invariant, duplicates across users, untouched
  Pulsarr tables, write guard, failure never wipes data, dry-run does not poison apply, injection, purge.
NOT tested: anything against a live Plex, Docker networking, the real Pulsarr code, the UI. The compose files have not been run through `docker compose config`.

## Runbook (each phase waits for your approval)
**0. Prerequisites.** Approve the plan; a GitHub account for a public fork and CI; the dedicated Plex account per `docs/PLEX_ACCOUNT_SETUP.md`;
the v1.2.0 source files named in `docs/PULSARR_PATCH.md` so the bindings can be written and reviewed.

**1. Build in CI, not on your server.** Fork `jamcalli/Pulsarr` at tag `v1.2.0`. Pin the workflow's actions to SHAs, run it: tests, sidecar image
and patched Pulsarr image to a PUBLIC GHCR package (no secrets in images; Pulsarr is GPL, so keep the fork public). `scripts/pin-digests.sh`
writes digests into the compose files. Record the registry digest of upstream `lakker/pulsarr:1.2.0`.

**2. Prove what is running, record the rollback target.** Run `scripts/verify-readonly.sh` (section B) in the Pulsarr terminal. CI computes the same
fingerprint from the upstream image. Equal = your build equals the tag. Rollback image: `lakker/pulsarr@sha256:<digest from CI>`
(fallback `lakker/pulsarr:1.2.0`). Whether the tag is immutable is unverified, which is why the digest is recorded.

**3. Backup (CasaOS Files app; no host shell).** Stop the Pulsarr app, copy `/DATA/AppData/pulsarr` to a dated folder, start the app.
Stopping avoids copying SQLite mid-write. The backup is for disaster only; rollback never restores it.

**4. Deploy sidecars in report-only mode.** Import `compose/docker-compose.sidecars.yml` via CasaOS Custom Install. In the gateway
container terminal write the token with hidden input:
```
umask 077; printf 'Plex token: '; stty -echo; read -r T; stty echo; echo; printf %s "$T" > /secrets/plex_token; unset T
ls -l /secrets
```
The worker runs `WORKER_MODE=report-only`: it prints a summary (movies, shows, items without identifiers, duplicates, identifier coverage) to
its logs and contacts nothing else. Review it with Claude. A 401 from `/sections` means a server-specific token is needed.

**5. Network proof** (run in the worker AND gateway terminals; every line must say blocked):
```
python - <<'PY'
import socket
for h,p in (("192.168.20.100",32400),("192.168.0.103",3003),("1.1.1.1",443)):
    try: socket.create_connection((h,p),timeout=3).close(); print("REACHABLE (BAD):",h,p)
    except OSError: print("blocked (good):",h,p)
PY
```
The forwarder is expected to reach 192.168.20.100:32400 and, until a host firewall exists, other LAN hosts too (documented limitation).

**6. Patched Pulsarr in dry-run.** Create the ingest secret in the worker terminal
(`umask 077; head -c 48 /dev/urandom | base64 | tr -d '+/=\n' > /ingest-secret/ingest_secret`), apply `compose/pulsarr-compose-snippet.yml` to the
existing app (same port, same data volume, image by digest), mode `dry-run`; set the worker to `push`. Read `GET /v1/plex-availability/report`.
Nothing is applied.

**7. Apply.** After you approve the report, set `PLEX_AVAILABILITY_MODE=apply`. Counters and badges appear. Verify Requested/Grabbed/Notified
statistics and request history are unchanged.

**8. Host firewall (when you have a host shell).** Limit the forwarder's egress network to `192.168.20.100:32400` in the DOCKER-USER chain
(rules to be written and reviewed with you then). Re-run step 5. Optionally remove the forwarder.

## Rollback (never restores an old database)
1. Pause: stop `plex-worker`. Pulsarr keeps its last data and marks it stale after 15 minutes; nothing is claimed unavailable.
2. Disable: `PLEX_AVAILABILITY_MODE=off`, restart Pulsarr: badges, counters and routes disappear; stock behaviour.
3. Original image: set `lakker/pulsarr@sha256:<original digest>` on the same volume. Tables are created at runtime, not by Pulsarr migrations,
   so the original image should start normally (UNVERIFIED until script section C is read). For a clean DB, run one start with
   `PLEX_AVAILABILITY_MODE=purge` BEFORE reverting the image.
4. Remove the sidecar app and the `plex_token` and `plex-avail-ingest-secret` volumes. Remove the dedicated account from Manage Library Access.
5. Requests, Watchlists, settings, history and notifications are never restored from backup, so nothing created after deployment is lost.
   There are no status changes to reverse because none are made. Plex configuration, media and NOMAD are untouched at every step.

## Upgrades
Pinned to 1.2.0. To adopt a newer upstream: rebase the small patch, re-run all tests and the acceptance criteria, rebuild, repeat steps 2 and 6 in dry-run before apply.
