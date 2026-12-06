import { parseGuids } from '@utils/guid-handler.js'
import type { Knex } from 'knex'
import type { WatchItem } from './core.js'
import type { Requested } from './fulfillment.js'

interface Row {
  id: number | string
  type: string | null
  guids: string | string[] | null
  status: string | null
}

function cutoffISO(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return date.toISOString()
}

/**
 * SELECT-only read of `watchlist_items`, using the same population and `days`
 * filter as the dashboard's status distribution. Unknown types are skipped so
 * they can never be matched to a movie or a show.
 */
export async function loadWatchlist(
  knex: Knex,
  days = 0,
): Promise<WatchItem[]> {
  let query = knex('watchlist_items').select<Row[]>(
    'id',
    'type',
    'guids',
    'status',
  )
  if (days > 0) query = query.where('created_at', '>=', cutoffISO(days))
  const rows = await query
  const items: WatchItem[] = []
  for (const row of rows) {
    const type = (row.type ?? '').toLowerCase()
    if (type !== 'movie' && type !== 'show') continue
    items.push({
      id: row.id,
      type,
      guids: parseGuids(row.guids ?? undefined),
      status: row.status ?? undefined,
    })
  }
  return items
}

interface RequestedRow {
  id: number | string
  user_id: number | string
  key: string
  title: string | null
  type: string | null
  guids: string | string[] | null
  status: string | null
}

/** SELECT-only. Requests that are still "requested", with what is needed to address them later. */
export async function loadRequested(knex: Knex): Promise<Requested[]> {
  const rows = await knex('watchlist_items')
    .where({ status: 'requested' })
    .select<RequestedRow[]>(
      'id',
      'user_id',
      'key',
      'title',
      'type',
      'guids',
      'status',
    )
  const out: Requested[] = []
  for (const row of rows) {
    const type = (row.type ?? '').toLowerCase()
    if (type !== 'movie' && type !== 'show') continue
    out.push({
      id: Number(row.id),
      userId: Number(row.user_id),
      key: row.key,
      title: row.title ?? '',
      type,
      guids: parseGuids(row.guids ?? undefined),
      status: row.status ?? 'requested',
    })
  }
  return out
}

/** SELECT-only. Titles and owners for the given request ids, for display. */
export async function loadTitles(
  knex: Knex,
  ids: number[],
): Promise<Map<number, { title: string; userId: number }>> {
  const map = new Map<number, { title: string; userId: number }>()
  if (ids.length === 0) return map
  const rows = await knex('watchlist_items')
    .whereIn('id', ids)
    .select<
      Array<{
        id: number | string
        title: string | null
        user_id: number | string
      }>
    >('id', 'title', 'user_id')
  for (const r of rows)
    map.set(Number(r.id), { title: r.title ?? '', userId: Number(r.user_id) })
  return map
}
