import type { Ids, PlexItem } from './core.js'

/** Minimal DB seam. In Pulsarr, adapt the existing knex instance (knex.raw) to this interface. */
export interface Db {
  // biome-ignore lint/suspicious/noExplicitAny: row shape is chosen by each caller
  all<T = any>(sql: string, params?: unknown[]): Promise<T[]>
  run(sql: string, params?: unknown[]): Promise<void>
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>
}

export interface State {
  last_success_at: string | null
  last_attempt_at: string | null
  last_error: string | null
  snapshot_hash: string | null
  item_count: number
  seq: number
  last_report_json: string | null
}

/** Defense in depth: this feature may only WRITE to its own tables. Any other write throws
 *  (as a rejected promise, so callers can never get a synchronous exception). */
export function writeGuard(db: Db): Db {
  const check = (sql: string) => {
    const s = sql.trim().replace(/\s+/g, ' ')
    if (/^(select|with)\b/i.test(s)) return
    const m =
      /^(?:insert (?:or \w+ )?into|update|delete from|create table(?: if not exists)?|create index(?: if not exists)? \w+ on|drop table(?: if exists)?|alter table) "?([a-z_]+)"?/i.exec(
        s,
      )
    if (m && /^plex_availability_/.test(m[1])) return
    if (/^(begin|commit|rollback)\b/i.test(s)) return
    throw new Error('plex-availability write guard: refused statement')
  }
  const wrap = (d: Db): Db => ({
    all: async (sql, p) => {
      check(sql)
      return d.all(sql, p)
    },
    run: async (sql, p) => {
      check(sql)
      return d.run(sql, p)
    },
    transaction: async (fn) => d.transaction((tx) => fn(wrap(tx))),
  })
  return wrap(db)
}

export async function ensureSchema(db: Db): Promise<void> {
  await db.run(`CREATE TABLE IF NOT EXISTS plex_availability_items (
    item_ref TEXT PRIMARY KEY, media_type TEXT NOT NULL, tmdb TEXT, tvdb TEXT, imdb TEXT, plex_guid TEXT, title TEXT,
    first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, last_seen_seq INTEGER NOT NULL)`)
  await db.run(
    `CREATE INDEX IF NOT EXISTS plex_availability_items_seq ON plex_availability_items (last_seen_seq)`,
  )
  await db.run(`CREATE TABLE IF NOT EXISTS plex_availability_state (
    id INTEGER PRIMARY KEY, last_success_at TEXT, last_attempt_at TEXT, last_error TEXT, snapshot_hash TEXT,
    item_count INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0, last_report_json TEXT)`)
  await db.run(
    `INSERT INTO plex_availability_state (id) VALUES (1) ON CONFLICT(id) DO NOTHING`,
  )
}

export async function dropSchema(db: Db): Promise<void> {
  await db.run(`DROP TABLE IF EXISTS plex_availability_items`)
  await db.run(`DROP TABLE IF EXISTS plex_availability_state`)
}

export async function getState(db: Db): Promise<State> {
  const rows = await db.all<State>(
    `SELECT last_success_at, last_attempt_at, last_error, snapshot_hash, item_count, seq, last_report_json FROM plex_availability_state WHERE id = 1`,
  )
  return rows[0]
}

export async function loadItems(db: Db): Promise<PlexItem[]> {
  // biome-ignore lint/suspicious/noExplicitAny: rows are read field by field below
  const rows = await db.all<any>(
    `SELECT item_ref, media_type, tmdb, tvdb, imdb, plex_guid, title FROM plex_availability_items`,
  )
  return rows.map((r) => {
    const ids: Ids = {}
    if (r.tmdb) ids.tmdb = r.tmdb
    if (r.tvdb) ids.tvdb = r.tvdb
    if (r.imdb) ids.imdb = r.imdb
    if (r.plex_guid) ids.plex = r.plex_guid
    return {
      ref: r.item_ref,
      type: r.media_type,
      ids,
      title: r.title ?? undefined,
    }
  })
}

/** Replaces the stored set atomically. first_seen_at records when the SYNC first saw the item,
 *  never an acquisition date. */
export async function applySnapshot(
  db: Db,
  items: PlexItem[],
  hash: string,
  nowIso: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const st = await getState(tx)
    const seq = st.seq + 1
    for (const i of items) {
      await tx.run(
        `INSERT INTO plex_availability_items (item_ref, media_type, tmdb, tvdb, imdb, plex_guid, title, first_seen_at, last_seen_at, last_seen_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_ref) DO UPDATE SET media_type = excluded.media_type, tmdb = excluded.tmdb, tvdb = excluded.tvdb,
           imdb = excluded.imdb, plex_guid = excluded.plex_guid, title = excluded.title,
           last_seen_at = excluded.last_seen_at, last_seen_seq = excluded.last_seen_seq`,
        [
          i.ref,
          i.type,
          i.ids.tmdb ?? null,
          i.ids.tvdb ?? null,
          i.ids.imdb ?? null,
          i.ids.plex ?? null,
          i.title ?? null,
          nowIso,
          nowIso,
          seq,
        ],
      )
    }
    await tx.run(
      `DELETE FROM plex_availability_items WHERE last_seen_seq <> ?`,
      [seq],
    )
    await tx.run(
      `UPDATE plex_availability_state SET last_success_at = ?, last_attempt_at = ?, last_error = NULL, snapshot_hash = ?, item_count = ?, seq = ? WHERE id = 1`,
      [nowIso, nowIso, hash, items.length, seq],
    )
  })
}

/** A failure only records the attempt. It never touches items or last_success_at. */
export async function recordFailure(
  db: Db,
  code: string,
  nowIso: string,
): Promise<void> {
  await db.run(
    `UPDATE plex_availability_state SET last_attempt_at = ?, last_error = ? WHERE id = 1`,
    [nowIso, code],
  )
}

export async function touchHeartbeat(
  db: Db,
  hash: string,
  nowIso: string,
): Promise<boolean> {
  const st = await getState(db)
  if (st.snapshot_hash !== hash) return false
  await db.run(
    `UPDATE plex_availability_state SET last_success_at = ?, last_attempt_at = ?, last_error = NULL WHERE id = 1`,
    [nowIso, nowIso],
  )
  return true
}

/** Dry-run stores ONLY the report and the attempt time. It must not touch snapshot_hash, item_count,
 *  last_success_at or the items table: apply mode trusts those. */
export async function saveDryRun(
  db: Db,
  reportJson: string,
  nowIso: string,
): Promise<void> {
  await db.run(
    `UPDATE plex_availability_state SET last_attempt_at = ?, last_error = NULL, last_report_json = ? WHERE id = 1`,
    [nowIso, reportJson],
  )
}
