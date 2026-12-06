// Pure logic. No I/O, no network, no Plex client, no Pulsarr service imports.
// Title-level only: movies and shows. Seasons and episodes do not exist here.

export type MediaType = 'movie' | 'show'
export type IdKind = 'tmdb' | 'tvdb' | 'imdb' | 'plex'
export type Ids = Partial<Record<IdKind, string>>

export interface PlexItem {
  ref: string
  type: MediaType
  ids: Ids
  title?: string
}

/** The only fields of a Pulsarr watchlist row this feature ever reads. */
export interface WatchItem {
  id: string | number
  type: MediaType
  guids: string[]
  status?: string
}

export type AvailabilityState = 'on_plex' | 'not_on_plex' | 'unverified'
export type UnverifiedReason =
  | 'not_applied'
  | 'no_snapshot'
  | 'stale'
  | 'no_identifiers'
  | 'conflict'
export interface Availability {
  state: AvailabilityState
  reason?: UnverifiedReason
  stale?: boolean
}

export interface Context {
  applied: boolean
  hasSnapshot: boolean
  lastSuccessMs: number | null
  nowMs: number
  staleAfterMs: number
  index: Index
}
export type Index = Map<string, PlexItem[]>

const KINDS: IdKind[] = ['tmdb', 'tvdb', 'imdb', 'plex']

/** Accepts "tmdb:123", "tmdb://123", "imdb:tt123", "tvdb:456". Null for anything else. */
export function normalizeGuid(raw: unknown): [IdKind, string] | null {
  if (typeof raw !== 'string') return null
  const m = /^(tmdb|tvdb|imdb)(?::\/\/|:)([A-Za-z0-9]+)$/i.exec(raw.trim())
  if (!m) return null
  const kind = m[1].toLowerCase() as IdKind
  const val = m[2]
  if (kind === 'imdb')
    return /^tt[0-9]{5,10}$/i.test(val) ? [kind, val.toLowerCase()] : null
  return /^[0-9]{1,12}$/.test(val) ? [kind, String(parseInt(val, 10))] : null
}

export function idsFromGuids(guids: string[]): Ids {
  const ids: Ids = {}
  for (const g of guids ?? []) {
    const n = normalizeGuid(g)
    if (n && ids[n[0]] === undefined) ids[n[0]] = n[1]
  }
  return ids
}

const key = (t: MediaType, k: IdKind, v: string) => `${t}|${k}|${v}`

export function buildIndex(items: PlexItem[]): Index {
  const idx: Index = new Map()
  for (const it of items) {
    for (const k of KINDS) {
      const v = it.ids[k]
      if (v === undefined) continue
      const kk = key(it.type, k, v)
      const arr = idx.get(kk)
      if (arr) arr.push(it)
      else idx.set(kk, [it])
    }
  }
  return idx
}

export type MatchResult = 'match' | 'conflict' | 'none' | 'no_ids'

/** A match needs at least one agreeing identifier and no disagreeing identifier of the same kind.
 *  Titles are never compared. */
export function matchItem(w: WatchItem, index: Index): MatchResult {
  const wids = idsFromGuids(w.guids)
  const kinds = KINDS.filter((k) => k !== 'plex' && wids[k] !== undefined)
  if (kinds.length === 0) return 'no_ids'
  const cands = new Set<PlexItem>()
  for (const k of kinds) {
    const id = wids[k]
    if (id === undefined) continue
    for (const c of index.get(key(w.type, k, id)) ?? []) cands.add(c)
  }
  if (cands.size === 0) return 'none'
  for (const c of cands) {
    let agree = 0,
      conflict = 0
    for (const k of kinds) {
      const pv = c.ids[k]
      if (pv === undefined) continue
      if (pv === wids[k]) agree++
      else conflict++
    }
    if (agree > 0 && conflict === 0) return 'match'
  }
  return 'conflict'
}

/** Never returns not_on_plex unless the snapshot is applied, present AND fresh. */
export function computeAvailability(w: WatchItem, c: Context): Availability {
  if (!c.applied) return { state: 'unverified', reason: 'not_applied' }
  if (!c.hasSnapshot || c.lastSuccessMs === null)
    return { state: 'unverified', reason: 'no_snapshot' }
  const stale = c.nowMs - c.lastSuccessMs > c.staleAfterMs
  const m = matchItem(w, c.index)
  if (m === 'no_ids') return { state: 'unverified', reason: 'no_identifiers' }
  if (m === 'conflict')
    return { state: 'unverified', reason: 'conflict', stale }
  if (m === 'match')
    return stale ? { state: 'on_plex', stale: true } : { state: 'on_plex' }
  return stale
    ? { state: 'unverified', reason: 'stale', stale: true }
    : { state: 'not_on_plex' }
}

export interface Counters {
  total: number
  on_plex: number
  not_on_plex: number
  unverified: number
  unverifiedByReason: Partial<Record<UnverifiedReason, number>>
  staleData: boolean
}

export function summarize(states: Availability[]): Counters {
  const c: Counters = {
    total: states.length,
    on_plex: 0,
    not_on_plex: 0,
    unverified: 0,
    unverifiedByReason: {},
    staleData: false,
  }
  for (const s of states) {
    c[s.state]++
    if (s.stale) c.staleData = true
    if (s.state === 'unverified' && s.reason)
      c.unverifiedByReason[s.reason] = (c.unverifiedByReason[s.reason] ?? 0) + 1
  }
  return c
}

export interface Report {
  examined: number
  moviesMatched: number
  showsMatched: number
  available: number
  unavailable: number
  ambiguous: number
  noIdentifiers: number
  deferred: number
  alreadyProcessed: number
  proposedVisibleChanges: number
  errors: string[]
}

export function buildReport(
  watch: WatchItem[],
  ctx: Context,
  errors: string[] = [],
): Report {
  const r: Report = {
    examined: watch.length,
    moviesMatched: 0,
    showsMatched: 0,
    available: 0,
    unavailable: 0,
    ambiguous: 0,
    noIdentifiers: 0,
    deferred: 0,
    alreadyProcessed: 0,
    proposedVisibleChanges: 0,
    errors,
  }
  const asApplied: Context = { ...ctx, applied: true }
  for (const w of watch) {
    const a = computeAvailability(w, asApplied)
    if (a.state === 'on_plex') {
      r.available++
      if (w.type === 'movie') r.moviesMatched++
      else r.showsMatched++
      if (w.status === 'grabbed' || w.status === 'notified')
        r.alreadyProcessed++
    } else if (a.state === 'not_on_plex') r.unavailable++
    else if (a.reason === 'conflict') r.ambiguous++
    else if (a.reason === 'no_identifiers') r.noIdentifiers++
    else r.deferred++
    if (a.state !== 'unverified') r.proposedVisibleChanges++
  }
  return r
}

// ---- ingest payload validation ----
export interface SnapshotPayload {
  schema: 1
  kind: 'snapshot'
  complete: true
  contentHash: string
  generatedAt: string
  items: PlexItem[]
}
export type Parsed =
  | { ok: true; kind: 'snapshot'; value: SnapshotPayload }
  | { ok: true; kind: 'heartbeat'; value: { contentHash: string } }
  | { ok: true; kind: 'failure'; value: { error: string } }
  | { ok: false; error: string }

const MAX_ITEMS = 200_000
const ID_RE: Record<IdKind, RegExp> = {
  tmdb: /^[0-9]{1,12}$/,
  tvdb: /^[0-9]{1,12}$/,
  imdb: /^tt[0-9]{5,10}$/,
  plex: /^[0-9a-f]{24}$/,
}

// biome-ignore lint/suspicious/noExplicitAny: untrusted input, every field is validated below
export function parsePayload(p: any): Parsed {
  if (!p || typeof p !== 'object' || p.schema !== 1)
    return { ok: false, error: 'bad_schema' }
  if (p.kind === 'failure') {
    return typeof p.error === 'string' && /^[a-z0-9_]{1,40}$/.test(p.error)
      ? { ok: true, kind: 'failure', value: { error: p.error } }
      : { ok: false, error: 'bad_failure' }
  }
  if (
    typeof p.contentHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(p.contentHash)
  )
    return { ok: false, error: 'bad_hash' }
  if (p.kind === 'heartbeat')
    return {
      ok: true,
      kind: 'heartbeat',
      value: { contentHash: p.contentHash },
    }
  if (p.kind !== 'snapshot') return { ok: false, error: 'bad_kind' }
  if (p.complete !== true) return { ok: false, error: 'incomplete' }
  if (!Array.isArray(p.items) || p.items.length > MAX_ITEMS)
    return { ok: false, error: 'bad_items' }
  const seen = new Set<string>()
  const items: PlexItem[] = []
  for (const i of p.items) {
    if (!i || typeof i.ref !== 'string' || i.ref.length > 64 || seen.has(i.ref))
      return { ok: false, error: 'bad_item' }
    if (i.type !== 'movie' && i.type !== 'show')
      return { ok: false, error: 'bad_item_type' }
    if (!i.ids || typeof i.ids !== 'object')
      return { ok: false, error: 'bad_ids' }
    const ids: Ids = {}
    for (const [k, v] of Object.entries(i.ids)) {
      if (!(k in ID_RE) || typeof v !== 'string' || !ID_RE[k as IdKind].test(v))
        return { ok: false, error: 'bad_id_value' }
      ids[k as IdKind] = v
    }
    if (Object.keys(ids).length === 0) return { ok: false, error: 'no_ids' }
    seen.add(i.ref)
    items.push({
      ref: i.ref,
      type: i.type,
      ids,
      title: typeof i.title === 'string' ? i.title.slice(0, 120) : undefined,
    })
  }
  return {
    ok: true,
    kind: 'snapshot',
    value: {
      schema: 1,
      kind: 'snapshot',
      complete: true,
      contentHash: p.contentHash,
      generatedAt: String(p.generatedAt ?? ''),
      items,
    },
  }
}

/** Refuse to replace a large set with a much smaller one: a partial Plex view must not erase availability. */
export function dropIsSuspect(
  prevCount: number,
  newCount: number,
  ratio = 0.7,
): boolean {
  return prevCount >= 20 && newCount < prevCount * ratio
}
