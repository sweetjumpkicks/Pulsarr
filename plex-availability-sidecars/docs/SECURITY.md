# Security model

## Components and what each holds
| Component | Plex token | Pulsarr credential | Route to Plex | Route to Pulsarr | Writable state |
|---|---|---|---|---|---|
| plex-gateway | YES (non-owner, read scope) | none | only via forwarder | none | `/secrets` volume |
| plex-forwarder | none | none | one hard-wired host:port (L4 only) | none | none |
| availability-worker | none | scoped ingest secret (write-only, one URL) | none | ingest URL only | `/ingest-secret` volume |
| Pulsarr (patched) | owner token (pre-existing) | n/a | yes (pre-existing code) | n/a | existing data + 2 additive tables |

## Technically enforced (independent of application logic)
| # | Property | Mechanism | Evidence |
|---|---|---|---|
| E1 | Worker cannot reach Plex, Radarr, Sonarr or any media/NOMAD service | `internal: true` networks, no published ports, no shared volumes | `test_compose.py`; live proof in README step 5 |
| E2 | Worker holds no Plex credential and no Pulsarr admin key | Credentials mounted only into the gateway; only the scoped secret into the worker | `test_compose.py`, `test_worker.py::StructuralIsolation` |
| E3 | Nothing a client sends can choose a Plex path, query, method or header | Gateway is not a proxy: matches the RAW request line against 4 fixed shapes, builds the upstream URL from validated integers | `test_gateway.py` (31 hostile targets, 8 methods, override headers, bodies) |
| E4 | Gateway only issues literal `GET`; redirects never followed | Single `conn.request("GET", ...)` call site | `test_gateway.py`, structural test |
| E5 | TLS to Plex always verified; token never sent to an untrusted peer | `CERT_REQUIRED` + hostname check; tested with wrong CA, default store, wrong hostname | `test_gateway.py::TlsAndSecrets` |
| E6 | The token-holding container has no direct LAN route | Gateway on `internal` network only; the secret-free forwarder is the single egress holder, pinned to one destination | `test_compose.py`; live proof |
| E7 | Non-root, read-only, no capabilities, no new privileges, no Docker socket, not privileged | Compose hardening template | `test_compose.py` |

## Controlled only by code (NOT technically enforced)
| # | Property | Control | Honest status |
|---|---|---|---|
| C1 | New code inside Pulsarr cannot write to Plex | The feature has no outbound code: no scheduler, HTTP client or Plex client; inbound ingest and SELECT-only watchlist reads. A static test forbids network/process/Plex imports | Evidence, not proof: Pulsarr's runtime does not sandbox modules |
| C2 | The feature writes only to its own tables | `writeGuard()` refuses any other write statement | Defense in depth inside one process |
| C3 | No status, history, timestamp or notification changes | No call to update/bulk-update, notification, routing or label-sync code (static test) plus a before/after table dump test | Same limit as C1 |

## Why C1 cannot be a hard guarantee
Pulsarr is one process holding the owner token and open network access; anything loaded in it inherits that. The only technical fix is to
force ALL of Pulsarr's Plex traffic through a policy proxy, which would change existing behaviour (label sync, webhooks, session monitor)
and was not requested. This design instead makes the new in-process code a passive receiver: all active logic and all outbound
connections live in the isolated worker and gateway. A stronger alternative exists (see "Stronger option" below) at the cost of existing features.

## Stronger option (not recommended now)
Run Pulsarr's own Plex traffic through the gateway-style allowlisting proxy, so the owner token is held outside Pulsarr. Pulsarr's label
sync and playlist protection need Plex writes, so they would break or require allowlisting write routes, which defeats the point.

## Remaining trusted components
Docker daemon and host; the gateway source (~150 lines, tested); the socat forwarder image; the Pulsarr process and its owner token; the Plex
server; the CasaOS admin; the build pipeline and supply chain (pin digests, verify signatures); whoever handles the token at bootstrap.

## Limitations
1. A non-owner Plex token limits what is visible. It does NOT make the token read-only: Plex has GET endpoints that act (library refresh,
   mark watched). Only E3/E4 stop the gateway using them. A fully compromised gateway (remote code execution) could call them with that
   user's permissions. A shared user may be refused the refresh endpoint, but that is UNVERIFIED and not relied on.
2. A compromised forwarder can reach the LAN until a host firewall limits its egress to 192.168.20.100:32400. It holds no token and no logic.
   This interim state is not the final configuration you asked for.
3. A LAN client can reach Pulsarr's published port and could POST to the ingest route; it needs the ingest secret. Worst case with the
   secret: wrong availability flags, never a Plex or Arr action. A per-route rate limit and 8 MB body limit are REQUIRED in the Pulsarr
   binding and are not yet implemented or tested.
4. Availability is only as good as Plex's identifiers. Unmatched or legacy-agent items are "unverified", never guessed from titles.
5. Not tested: concurrent ingest from two workers; live Docker network behaviour (verified statically; proven live in README step 5).
6. Any container on gw-net (including the forwarder) can call the gateway's four fixed read routes; there is no per-client auth there.

## Threat model, abbreviated
- Malicious or buggy Plex response: bounded in the gateway (size, content type) and strictly validated in `parsePayload`.
- Compromised worker: cannot reach Plex or Arr; can post availability data to one URL.
- Hostile LAN client: no credential reachable; ingest needs a secret; payloads validated; SQL parameterised.
- Token leakage: file-mounted, never in env/compose/logs; log lines never include client input, headers or bodies (tested).
- Supply chain: stdlib-only Python, no pip; base images pinned by digest; builds reproducible from a pinned upstream tag.
