import type { Availability, WatchItem } from './core.js'

interface Attachable {
  contentType: string
  guids: string[]
  plexAvailability?: Availability
}

interface StateSource {
  stateFor(items: WatchItem[]): Promise<Availability[]>
}

/**
 * Adds a read-only `plexAvailability` label to request items in memory.
 * Nothing is written. Items whose type is neither movie nor show are left
 * without a label.
 */
export async function attachAvailability<T extends Attachable>(
  service: StateSource,
  items: T[],
): Promise<T[]> {
  const eligible = items.filter(
    (item) => item.contentType === 'movie' || item.contentType === 'show',
  )
  if (eligible.length === 0) return items
  const states = await service.stateFor(
    eligible.map((item, i) => ({
      id: i,
      type: item.contentType as 'movie' | 'show',
      guids: item.guids,
    })),
  )
  eligible.forEach((item, i) => {
    item.plexAvailability = states[i]
  })
  return items
}
