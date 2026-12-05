import type { Knex } from 'knex'
import type { Db } from './repo.js'

/** SQLite returns an array from raw(), PostgreSQL returns `{ rows }`. */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  const rows = (result as { rows?: unknown } | null)?.rows
  return Array.isArray(rows) ? (rows as T[]) : []
}

/**
 * Adapts Pulsarr's existing Knex connection to the feature's small `Db` seam.
 * The seam itself is wrapped by `writeGuard`, which only lets statements that
 * touch `plex_availability_*` tables write.
 */
export function knexDb(knex: Knex | Knex.Transaction): Db {
  return {
    async all<T = unknown>(sql: string, params: unknown[] = []) {
      return rowsOf<T>(await knex.raw(sql, params as Knex.RawBinding[]))
    },
    async run(sql: string, params: unknown[] = []) {
      await knex.raw(sql, params as Knex.RawBinding[])
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      return (knex as Knex).transaction((trx) => fn(knexDb(trx)))
    },
  } as Db
}
