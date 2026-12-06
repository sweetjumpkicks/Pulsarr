import {
  type Availability,
  buildIndex,
  buildReport,
  type Context,
  type Counters,
  computeAvailability,
  dropIsSuspect,
  parsePayload,
  type Report,
  summarize,
  type WatchItem,
} from './core.js'
import {
  applySnapshot,
  type Db,
  ensureSchema,
  getState,
  loadItems,
  recordFailure,
  saveDryRun,
  touchHeartbeat,
  writeGuard,
} from './repo.js'

export type Mode = 'off' | 'dry-run' | 'apply'

export interface Deps {
  db: Db // wrapped with writeGuard() by makeService
  mode: Mode
  now: () => number // ms
  loadWatchlist: () => Promise<WatchItem[]> // SELECT-only adapter over Pulsarr's existing persistence layer
  staleAfterMs?: number // default 15 min (three missed 5-minute cycles)
}

export interface IngestResult {
  code: number
  body: Record<string, unknown>
}

export function makeService(raw: Deps) {
  const deps = { ...raw, db: writeGuard(raw.db) }
  const staleAfterMs = deps.staleAfterMs ?? 15 * 60_000
  const iso = () => new Date(deps.now()).toISOString()

  /** Call once at startup. Creates only this feature's tables. Nothing happens when mode is "off". */
  async function init(): Promise<void> {
    if (deps.mode !== 'off') await ensureSchema(deps.db)
  }

  async function context(): Promise<Context> {
    const st = await getState(deps.db)
    const items = deps.mode === 'apply' ? await loadItems(deps.db) : []
    return {
      applied: deps.mode === 'apply',
      hasSnapshot: !!st?.last_success_at && !!st?.snapshot_hash,
      lastSuccessMs: st?.last_success_at
        ? Date.parse(st.last_success_at)
        : null,
      nowMs: deps.now(),
      staleAfterMs,
      index: buildIndex(items),
    }
  }

  let onApplied: (() => Promise<void>) | null = null
  function setOnApplied(fn: () => Promise<void>): void {
    onApplied = fn
  }

  async function ingest(body: unknown): Promise<IngestResult> {
    if (deps.mode === 'off') return { code: 404, body: { error: 'disabled' } }
    const p = parsePayload(body)
    if (!p.ok) return { code: 400, body: { error: p.error } }

    if (p.kind === 'failure') {
      await recordFailure(deps.db, p.value.error, iso())
      return { code: 200, body: { ok: true } }
    }
    if (p.kind === 'heartbeat') {
      if (deps.mode === 'apply') {
        return (await touchHeartbeat(deps.db, p.value.contentHash, iso()))
          ? { code: 200, body: { ok: true } }
          : { code: 409, body: { error: 'need_snapshot' } }
      }
      const st = await getState(deps.db)
      const last = st?.last_report_json
        ? JSON.parse(st.last_report_json).hash
        : null
      return last === p.value.contentHash
        ? { code: 200, body: { ok: true } }
        : { code: 409, body: { error: 'need_snapshot' } }
    }

    const snap = p.value
    const watch = await deps.loadWatchlist()
    if (deps.mode === 'dry-run') {
      const ctx: Context = {
        applied: false,
        hasSnapshot: true,
        lastSuccessMs: deps.now(),
        nowMs: deps.now(),
        staleAfterMs,
        index: buildIndex(snap.items),
      }
      const report: Report = buildReport(watch, ctx)
      await saveDryRun(
        deps.db,
        JSON.stringify({
          hash: snap.contentHash,
          at: iso(),
          plexItems: snap.items.length,
          report,
        }),
        iso(),
      )
      return { code: 200, body: { ok: true, dryRun: true } }
    }
    const st = await getState(deps.db)
    if (dropIsSuspect(st.item_count, snap.items.length)) {
      await recordFailure(deps.db, 'suspect_drop', iso())
      return { code: 422, body: { error: 'suspect_drop' } }
    }
    await applySnapshot(deps.db, snap.items, snap.contentHash, iso())
    // Optional follow-up step. It cannot fail the ingest and never sends anything.
    if (onApplied) await onApplied()
    return { code: 200, body: { ok: true, items: snap.items.length } }
  }

  async function stateFor(items: WatchItem[]): Promise<Availability[]> {
    const ctx = await context()
    return items.map((w) => computeAvailability(w, ctx))
  }

  async function counters(items: WatchItem[]): Promise<
    Counters & {
      mode: Mode
      lastSuccessAt: string | null
      lastError: string | null
    }
  > {
    const st = await getState(deps.db)
    const c = summarize(await stateFor(items))
    return {
      ...c,
      mode: deps.mode,
      lastSuccessAt: st?.last_success_at ?? null,
      lastError: st?.last_error ?? null,
    }
  }

  async function report(): Promise<unknown> {
    const st = await getState(deps.db)
    return st?.last_report_json ? JSON.parse(st.last_report_json) : null
  }

  return { init, ingest, stateFor, counters, report, setOnApplied }
}
