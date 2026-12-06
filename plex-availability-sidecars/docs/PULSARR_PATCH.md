# Pulsarr patch (v1.2.0)

`pulsarr-patch/plexavail-v1.2.0.patch` is a real git patch against upstream tag v1.2.0 (commit c2594c9).
`git apply --check` passes on a pristine checkout. It adds 19 files and touches 5 existing ones, about 290 lines in existing files.

## Existing files touched (small, additive)
- `src/routes/v1/stats/recent-requests.ts`, `src/routes/v1/users/watchlist.ts`: after the existing query, attach an in-memory `plexAvailability` label when the mode is not `off`.
- `src/schemas/shared/recent-request.schema.ts`: one optional field.
- `src/client/components/request-list/request-list.tsx`: availability pill next to the status pill.
- `src/client/features/home/components/analytics/pipeline-card.tsx`: a four-number strip (Total requested / On Plex / Not on Plex / Unverified). Hidden when the mode is `off`.
- `src/client/features/home/components/recent-requests.tsx`: client-side availability filter, shown only when items carry labels.

No migration is added. Tables are created at startup with `CREATE TABLE IF NOT EXISTS`, so the original image still starts after rollback.
No existing status, timestamp, notification or setting is written by this code.

## Configuration (environment)
`PLEX_AVAILABILITY_MODE` = off (default) | dry-run | apply | purge (drops the two tables, then acts as off)
`PLEX_AVAILABILITY_SECRET_FILE` = path to the shared ingest secret (16+ chars)
`PLEX_AVAILABILITY_STALE_MINUTES` = default 15

## What is verified here
- Feature logic (core/repo/service) typechecks under upstream compiler flags and passes 17 tests on SQLite.
- `test/glue-static.mjs` scans all new glue files: no fetch, no Plex client, no child_process, no writes outside `plex_availability_*` tables. 12 files, 0 flags.

## NOT verified here (no package installs were possible)
- The glue files (plugin, routes, knex adapter, schemas, React) were not compiled or run against upstream dependencies.
- Not yet checked: Knex `raw()` binding behaviour on both SQLite and PostgreSQL, the zod `z.any()` body for ingest, and plugin load order.
- Required in CI before any deployment: `bun install`, `bun run openapi:dev` (regenerates `api.d.ts`, which the client code relies on), typecheck, lint, the upstream test suite, and a build.
- Not done: availability filter on the per-user watchlist page (the pill does show there).

## Auto-complete (optional, off by default)

When a request is still `requested` and is found on Plex, mark it completed. Nothing is sent to anyone.

- Turn it on with `PLEX_AVAILABILITY_AUTOCOMPLETE=true` together with `PLEX_AVAILABILITY_MODE=apply`.
- `PLEX_AVAILABILITY_AUTOCOMPLETE_MAX` (default 25) is the most it will change in one go. If more are waiting
  it changes nothing and reports `refused` instead, so a mistake cannot mass-change your requests.
- It acts only on fresh data. Stale or missing data blocks it (`blocked`), so a Plex outage never completes anything.
- Preview any time, read-only: `GET /v1/plex-availability/fulfillment/plan`. Status: `GET /v1/plex-availability/fulfillment`.

**How a status changes.** Through exactly one call, `updateWatchlistItem(userId, key, { status: 'notified' })` in
`fulfillment-writer.ts`: Pulsarr's own persistence method, which moves a status forward only, writes the status
history and the row timestamp, and calls no notification code. `test/glue-static.mjs` fails the build if that file
does anything else, if any other file in the feature changes a status, or if any file imports a notification
service. Every row changed is recorded in `plex_availability_fulfilled`.

**Not reversible by this feature.** Pulsarr never moves a status backwards, so undoing it means restoring a
backup of the data folder. Back up first.
