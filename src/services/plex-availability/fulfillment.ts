import type { Availability, WatchItem } from './core.js'
import {
  clearMeta,
  countRows,
  type Db,
  eventIds,
  fulfilledIds,
  getMeta,
  insertEvent,
  recentEvents,
  recordFulfilled,
  removeFulfilled,
  setMeta,
} from './repo.js'

/**
 * Stage 1 and 2 of "treat Plex as fulfilment". Nothing here sends a message.
 *
 *  Stage 1 (quiet baseline): once, only when PLEX_AVAILABILITY_BASELINE_MAX is set, requests that are
 *  still "requested" and are currently on Plex are moved to "notified" through Pulsarr's own
 *  persistence method (injected as markNotified). That method only writes status, history and
 *  timestamps. It never touches the notification code.
 *
 *  Stage 2 (detect, log only): afterwards, a request that becomes on Plex while still "requested"
 *  is recorded in plex_availability_events. Status is not changed and nothing is sent.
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
  /** 0 disables the baseline. Otherwise the most requests the one-time baseline may change. */
  baselineMax: number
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

  /** Read-only. A request is a candidate only if it is still "requested", matched on Plex with fresh,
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

  async function runBaseline(p: Plan): Promise<void> {
    if (p.candidates.length > deps.baselineMax) {
      const msg = `over_max:${p.candidates.length}>${deps.baselineMax}`
      await setMeta(deps.db, 'baseline_error', msg)
      deps.log.warn(`Plex availability baseline refused (${msg})`)
      return
    }
    let updated = 0
    let skipped = 0
    for (const c of p.candidates) {
      // The audit row is written first, so a crash can never leave a changed request unrecorded.
      await recordFulfilled(deps.db, {
        watchlist_item_id: c.id,
        user_id: c.userId,
        item_key: c.key,
        prev_status: c.status,
        new_status: 'notified',
        action: 'baseline',
        at: iso(),
      })
      let ok = false
      try {
        ok = await deps.markNotified(c.userId, c.key)
      } catch {
        ok = false
      }
      if (ok) updated++
      else {
        await removeFulfilled(deps.db, c.id)
        skipped++
      }
    }
    await setMeta(deps.db, 'baseline_updated', String(updated))
    await setMeta(deps.db, 'baseline_skipped', String(skipped))
    await setMeta(deps.db, 'baseline_completed_at', iso())
    await clearMeta(deps.db, 'baseline_error')
    await clearMeta(deps.db, 'baseline_blocked')
    deps.log.info(
      `Plex availability baseline done: ${updated} set to notified, ${skipped} skipped`,
    )
  }

  async function detect(p: Plan): Promise<void> {
    const have = await eventIds(deps.db)
    const done = await fulfilledIds(deps.db)
    for (const c of p.candidates) {
      if (have.has(c.id) || done.has(c.id)) continue
      await insertEvent(deps.db, c.id, iso())
    }
  }

  /** Called after every successful snapshot in apply mode. Never throws into the ingest path. */
  async function afterIngest(): Promise<void> {
    if (deps.mode !== 'apply') return
    try {
      const baselineDone = await getMeta(deps.db, 'baseline_completed_at')
      if (!baselineDone && deps.baselineMax <= 0) return // feature idle until the operator opts in
      const p = await plan()
      if (p.blocked) {
        if (!baselineDone) await setMeta(deps.db, 'baseline_blocked', p.blocked)
        return
      }
      if (!baselineDone) await runBaseline(p)
      else await detect(p)
      await clearMeta(deps.db, 'fulfillment_last_error')
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'unknown'
      deps.log.warn(`Plex availability fulfillment step failed: ${msg}`)
      try {
        await setMeta(deps.db, 'fulfillment_last_error', msg.slice(0, 200))
      } catch {
        // best effort only
      }
    }
  }

  async function summary(limit = 50) {
    return {
      baselineEnabled: deps.baselineMax > 0,
      baselineMax: deps.baselineMax,
      baselineCompletedAt: await getMeta(deps.db, 'baseline_completed_at'),
      baselineUpdated: Number(
        (await getMeta(deps.db, 'baseline_updated')) ?? 0,
      ),
      baselineSkipped: Number(
        (await getMeta(deps.db, 'baseline_skipped')) ?? 0,
      ),
      baselineError: await getMeta(deps.db, 'baseline_error'),
      baselineBlocked: await getMeta(deps.db, 'baseline_blocked'),
      lastError: await getMeta(deps.db, 'fulfillment_last_error'),
      auditRows: await countRows(deps.db, 'plex_availability_fulfilled'),
      eventCount: await countRows(deps.db, 'plex_availability_events'),
      recentEvents: await recentEvents(deps.db, limit),
    }
  }

  return { plan, afterIngest, summary }
}

export type Fulfillment = ReturnType<typeof makeFulfillment>
