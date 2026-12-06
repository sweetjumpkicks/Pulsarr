import type { DatabaseService } from '@services/database.service.js'

/**
 * The ONLY place this feature changes a request's status. It calls Pulsarr's own persistence method,
 * which moves status forward only (never backwards), writes status history and the row timestamp, and
 * sends nothing. test/glue-static.mjs fails the build if this file does anything else, or if any other
 * file in this feature calls a status writer.
 */
export function makeNotifiedWriter(
  db: Pick<DatabaseService, 'updateWatchlistItem'>,
): (userId: number, key: string) => Promise<boolean> {
  return (userId, key) =>
    db.updateWatchlistItem(userId, key, { status: 'notified' })
}
