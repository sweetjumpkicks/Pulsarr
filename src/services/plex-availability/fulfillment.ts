import type { Availability, WatchItem } from './core.js'
import {
  clearMeta,
  countRows,
  type Db,
  getMeta,
  recordFulfilled,
  removeFulfilled,
  setMeta,
} from './repo.js'

/**
 * Auto-complete: a request that is still "requested" and is found on Plex is marked completed
 * ("notified" in Pulsarr's own vocabulary). Nothing here sends a message.
 *
 * Off unless the operator sets PLEX_AVAILABILITY_AUTOCOMPLETE. It only acts on fresh, applied data. It never
 * changes more than `maxPerCycle` requests at once: if more than that are waiting it stops and reports,
 * so a mistake cannot mass-change your requests. The status itself is written by the injected
 * markNotified, Pulsarr's own persistence method, which moves status forward only.
 */

export interface Requested {
  id: number
  userId: number
  key: string
  title: string
  type: 'movie' | 'show'
  guids: string[]
  status: string
}

export interface FulfillmentDeps {
  db: Db // already wrapped with writeGuard()
  mode: 'off' | 'dry-run' | 'apply'
  now: () => number
  autoComplete: boolean
  maxPerCycle: number
  loadRequested: () => Promise<Requested[]>
  stateFor: (items: WatchItem[]) => Promise<Availability[]>
  markNotified: (userId: number, key: string) => Promise<boolean>
  log: { info: (m: string) => void; warn: (m: string) => void }
}

export type PlanBlock = 'mode_not_apply' | 'no_snapshot' | 'stale'

export interface Plan {
  blocked: PlanBlock | null
  candidates: Requested[]
}

const UNSAFE_REASONS = new Set(['no_snapshot', 'not_applied', 'stale'])

export function makeFulfillment(deps: FulfillmentDeps) {
  const iso = () => new Date(deps.now()).toISOString()

  /** Read-only. A request is a candidate only if it is still "requested" and matched on Plex with fresh,
   *  applied data. A stale or missing snapshot blocks the whole plan instead of guessing. */
  async function plan(): Promise<Plan> {
    if (deps.mode !== 'apply')
      return { blocked: 'mode_not_apply', candidates: [] }
    const rows = await deps.loadRequested()
    const states = await deps.stateFor(
      rows.map((r) => ({
        id: r.id,
        type: r.type,
        guids: r.guids,
        status: r.status,
      })),
    )
    if (states.some((s) => s.stale)) return { blocked: 'stale', candidates: [] }
    if (states.some((s) => s.reason && UNSAFE_REASONS.has(s.reason)))
      return { blocked: 'no_snapshot', candidates: [] }
    const candidates = rows.filter(
      (r, i) => r.status === 'requested' && states[i].state === 'on_plex',
    )
    return { blocked: null, candidates }
  }

  /** Called after every successful snapshot in apply mode. Never throws into the ingest path. */
  async function afterIngest(): Promise<void> {
    if (deps.mode !== 'apply' || !deps.autoComplete) return
    try {
      await setMeta(deps.db, 'last_run_at', iso())
      const p = await plan()
      if (p.blocked) {
        await setMeta(deps.db, 'blocked', p.blocked)
        await setMeta(deps.db, 'last_run_completed', '0')
        return
      }
      await clearMeta(deps.db, 'blocked')
      if (p.candidates.length > deps.maxPerCycle) {
        const msg = `over_cap:${p.candidates.length}>${deps.maxPerCycle}`
        await setMeta(deps.db, 'refused', msg)
        await setMeta(deps.db, 'last_run_completed', '0')
        deps.log.warn(`Plex availability auto-complete refused (${msg})`)
        return
      }
      await clearMeta(deps.db, 'refused')
      let done = 0
      for (const c of p.candidates) {
        // The audit row is written first, so a crash can never leave a changed request unrecorded.
        await recordFulfilled(deps.db, {
          watchlist_item_id: c.id,
          user_id: c.userId,
          item_key: c.key,
          prev_status: c.status,
          new_status: 'notified',
          action: 'auto',
          at: iso(),
        })
        let ok = false
        try {
          ok = await deps.markNotified(c.userId, c.key)
        } catch {
          ok = false
        }
        if (ok) done++
        else await removeFulfilled(deps.db, c.id)
      }
      await setMeta(deps.db, 'last_run_completed', String(done))
      if (done > 0)
        deps.log.info(
          `Plex availability auto-complete: ${done} request(s) completed`,
        )
      await clearMeta(deps.db, 'fulfillment_last_error')
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'unknown'
      deps.log.warn(`Plex availability auto-complete failed: ${msg}`)
      try {
        await setMeta(deps.db, 'fulfillment_last_error', msg.slice(0, 200))
      } catch {
        // best effort only
      }
    }
  }

  async function summary() {
    return {
      autoComplete: deps.autoComplete,
      maxPerCycle: deps.maxPerCycle,
      lastRunAt: await getMeta(deps.db, 'last_run_at'),
      lastRunCompleted: Number(
        (await getMeta(deps.db, 'last_run_completed')) ?? 0,
      ),
      completedTotal: await countRows(deps.db, 'plex_availability_fulfilled'),
      blocked: await getMeta(deps.db, 'blocked'),
      refused: await getMeta(deps.db, 'refused'),
      lastError: await getMeta(deps.db, 'fulfillment_last_error'),
    }
  }

  return { plan, afterIngest, summary }
}

export type Fulfillment = ReturnType<typeof makeFulfillment>
