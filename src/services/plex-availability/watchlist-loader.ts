import { parseGuids } from '@utils/guid-handler.js'
import type { Knex } from 'knex'
import type { WatchItem } from './core.js'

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
