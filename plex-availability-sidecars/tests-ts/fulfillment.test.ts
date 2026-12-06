import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import type { WatchItem } from './svc/core.ts'
import { makeFulfillment, type Requested } from './svc/fulfillment.ts'
import { type Db, writeGuard } from './svc/repo.ts'
import { makeService, type Mode } from './svc/service.ts'

const H = (c: string) => createHash('sha256').update(c).digest('hex')

function sqliteDb(sqlite: DatabaseSync): Db {
  const db: Db = {
    async all(sql, params = []) {
      return sqlite.prepare(sql).all(...(params as never[])) as never[]
    },
    async run(sql, params = []) {
      sqlite.prepare(sql).run(...(params as never[]))
    },
    async transaction(fn) {
      sqlite.exec('BEGIN')
      try {
        const r = await fn(db)
        sqlite.exec('COMMIT')
        return r
      } catch (e) {
        sqlite.exec('ROLLBACK')
        throw e
      }
    },
  }
  return db
}

const RANK: Record<string, number> = { pending: 1, requested: 2, grabbed: 3, notified: 4 }

function seed(sqlite: DatabaseSync) {
  sqlite.exec(`CREATE TABLE watchlist_items (id INTEGER PRIMARY KEY, user_id INTEGER, key TEXT, type TEXT, title TEXT,
    guids TEXT, status TEXT, updated_at TEXT)`)
  sqlite.exec(`CREATE TABLE watchlist_status_history (id INTEGER PRIMARY KEY AUTOINCREMENT, watchlist_item_id INTEGER, status TEXT)`)
  sqlite.exec(`CREATE TABLE notifications (id INTEGER PRIMARY KEY, watchlist_item_id INTEGER, sent_at TEXT)`)
  const ins = sqlite.prepare('INSERT INTO watchlist_items VALUES (?,?,?,?,?,?,?,?)')
  const row = (id: number, user: number, type: string, title: string, guids: string[], status: string) =>
    ins.run(id, user, `k${id}`, type, title, JSON.stringify(guids), status, '2026-01-01')
  row(1, 1, 'movie', 'Alpha', ['tmdb:11'], 'requested')
  row(2, 2, 'movie', 'Alpha (other user)', ['tmdb:11'], 'requested')
  row(3, 1, 'movie', 'Already notified', ['tmdb:12'], 'notified')
  row(4, 1, 'show', 'A show', ['tvdb:200'], 'requested')
  row(5, 1, 'movie', 'Missing', ['tmdb:999'], 'requested')
  row(6, 1, 'movie', 'No ids', [], 'requested')
  row(7, 1, 'movie', 'Awaiting approval', ['tmdb:11'], 'pending')
  row(8, 1, 'movie', 'Grabbed', ['tmdb:11'], 'grabbed')
  sqlite.exec(`INSERT INTO notifications VALUES (1,3,'2026-01-06')`)
}

const snap = (items: unknown[], n = 1) => ({
  schema: 1,
  kind: 'snapshot',
  complete: true,
  contentHash: n.toString(16).padStart(64, '0'),
  generatedAt: 'x',
  items,
})
const plex = (ref: string, type: string, ids: Record<string, string>) => ({ ref, type, ids, title: ref })
const BASE = [plex('a@1', 'movie', { tmdb: '11' }), plex('b@1', 'movie', { tmdb: '12' }), plex('s@2', 'show', { tvdb: '200' })]

function snapshotOfOtherTables(sqlite: DatabaseSync, skipStatus = false): string {
  const cols = skipStatus ? 'id,user_id,key,type,title,guids,updated_at' : '*'
  return H(
    [`SELECT ${cols} FROM watchlist_items ORDER BY id`, 'SELECT * FROM notifications ORDER BY id']
      .map((q) => JSON.stringify(sqlite.prepare(q).all()))
      .join('|'),
  )
}

async function setup(opts: { baselineMax?: number; mode?: Mode; markResult?: (id: number) => boolean | 'throw' } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  seed(sqlite)
  const raw = sqliteDb(sqlite)
  let now = Date.parse('2026-12-05T12:00:00Z')
  const clock = { advance: (ms: number) => { now += ms } }
  const mode = opts.mode ?? 'apply'
  const loadWatchlist = async (): Promise<WatchItem[]> =>
    (sqlite.prepare('SELECT id, type, guids, status FROM watchlist_items ORDER BY id').all() as never[]).map(
      (r: { id: number; type: 'movie' | 'show'; guids: string; status: string }) => ({
        id: r.id, type: r.type, guids: JSON.parse(r.guids), status: r.status,
      }),
    )
  const loadRequested = async (): Promise<Requested[]> =>
    (sqlite.prepare("SELECT * FROM watchlist_items WHERE status = 'requested' ORDER BY id").all() as never[]).map(
      (r: { id: number; user_id: number; key: string; title: string; type: 'movie' | 'show'; guids: string; status: string }) => ({
        id: r.id, userId: r.user_id, key: r.key, title: r.title, type: r.type, guids: JSON.parse(r.guids), status: r.status,
      }),
    )
  const svc = makeService({ db: raw, mode, now: () => now, loadWatchlist })
  await svc.init()
  const markCalls: Array<[number, string]> = []
  // Stand-in for Pulsarr's updateWatchlistItem: status only moves forward, writes history, never notifies.
  const markNotified = async (userId: number, key: string) => {
    markCalls.push([userId, key])
    const item = sqlite.prepare('SELECT id, status FROM watchlist_items WHERE user_id = ? AND key = ?').get(userId, key) as
      | { id: number; status: string }
      | undefined
    if (!item) return false
    const decision = opts.markResult?.(item.id)
    if (decision === 'throw') throw new Error('boom')
    if (decision === false) return false
    if (RANK.notified <= RANK[item.status]) return false
    sqlite.prepare("UPDATE watchlist_items SET status = 'notified', updated_at = 'T' WHERE id = ?").run(item.id)
    sqlite.prepare("INSERT INTO watchlist_status_history (watchlist_item_id, status) VALUES (?, 'notified')").run(item.id)
    return true
  }
  const logs: string[] = []
  const fulfillment = makeFulfillment({
    db: writeGuard(raw),
    mode,
    now: () => now,
    baselineMax: opts.baselineMax ?? 0,
    loadRequested,
    stateFor: (items) => svc.stateFor(items),
    markNotified,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`) },
  })
  svc.setOnApplied(() => fulfillment.afterIngest())
  const statuses = () =>
    Object.fromEntries((sqlite.prepare('SELECT id, status FROM watchlist_items ORDER BY id').all() as { id: number; status: string }[]).map((r) => [r.id, r.status]))
  return { sqlite, raw, svc, fulfillment, clock, markCalls, statuses, logs, loadWatchlist }
}

test('baseline disabled by default: nothing changes, nothing is recorded', async () => {
  const t = await setup({ baselineMax: 0 })
  const before = snapshotOfOtherTables(t.sqlite)
  assert.equal((await t.svc.ingest(snap(BASE))).code, 200)
  assert.equal(snapshotOfOtherTables(t.sqlite), before)
  assert.equal(t.markCalls.length, 0)
  const s = await t.fulfillment.summary()
  assert.equal(s.baselineCompletedAt, null)
  assert.equal(s.eventCount, 0)
  assert.equal(s.auditRows, 0)
})

test('plan previews exactly the requested + on-Plex rows and changes nothing', async () => {
  const t = await setup({ baselineMax: 0 })
  await t.svc.ingest(snap(BASE))
  const before = snapshotOfOtherTables(t.sqlite)
  const p = await t.fulfillment.plan()
  assert.equal(p.blocked, null)
  assert.deepEqual(p.candidates.map((c) => c.id).sort(), [1, 2, 4]) // not 3 notified, 5 missing, 6 no ids, 7 pending, 8 grabbed
  assert.equal(snapshotOfOtherTables(t.sqlite), before)
})

test('baseline moves only the matching requested rows to notified, once, and sends nothing', async () => {
  const t = await setup({ baselineMax: 10 })
  const notificationsBefore = JSON.stringify(t.sqlite.prepare('SELECT * FROM notifications').all())
  await t.svc.ingest(snap(BASE))
  assert.deepEqual(t.statuses(), { 1: 'notified', 2: 'notified', 3: 'notified', 4: 'notified', 5: 'requested', 6: 'requested', 7: 'pending', 8: 'grabbed' })
  assert.equal(JSON.stringify(t.sqlite.prepare('SELECT * FROM notifications').all()), notificationsBefore)
  const s = await t.fulfillment.summary()
  assert.equal(s.baselineUpdated, 3)
  assert.equal(s.auditRows, 3)
  assert.ok(s.baselineCompletedAt)
  // second snapshot must not run the baseline again
  const calls = t.markCalls.length
  await t.svc.ingest(snap(BASE, 2))
  assert.equal(t.markCalls.length, calls)
})

test('baseline refuses when there are more candidates than the operator allowed', async () => {
  const t = await setup({ baselineMax: 2 })
  const before = snapshotOfOtherTables(t.sqlite)
  await t.svc.ingest(snap(BASE))
  assert.equal(snapshotOfOtherTables(t.sqlite), before)
  assert.equal(t.markCalls.length, 0)
  const s = await t.fulfillment.summary()
  assert.equal(s.baselineError, 'over_max:3>2')
  assert.equal(s.baselineCompletedAt, null)
})

test('stale or missing data blocks the baseline instead of guessing', async () => {
  const t = await setup({ baselineMax: 10 })
  await t.fulfillment.afterIngest() // no snapshot yet
  assert.equal(t.markCalls.length, 0)
  assert.equal((await t.fulfillment.summary()).baselineBlocked, 'no_snapshot')
  await t.svc.ingest(snap(BASE)) // runs the baseline immediately; use a fresh one for the stale case
  const u = await setup({ baselineMax: 10 })
  // store a snapshot without triggering the hook, then let it go stale
  u.svc.setOnApplied(async () => {})
  await u.svc.ingest(snap(BASE))
  u.clock.advance(16 * 60_000)
  await u.fulfillment.afterIngest()
  assert.equal(u.markCalls.length, 0)
  assert.equal((await u.fulfillment.summary()).baselineBlocked, 'stale')
})

test('dry-run and off modes never act', async () => {
  for (const mode of ['dry-run', 'off'] as Mode[]) {
    const t = await setup({ baselineMax: 10, mode })
    const before = snapshotOfOtherTables(t.sqlite)
    await t.svc.ingest(snap(BASE))
    await t.fulfillment.afterIngest()
    assert.equal(snapshotOfOtherTables(t.sqlite), before)
    assert.equal(t.markCalls.length, 0)
  }
})

test('a failed or throwing write is skipped, audited correctly, and does not stop the rest', async () => {
  const t = await setup({ baselineMax: 10, markResult: (id) => (id === 1 ? false : id === 2 ? 'throw' : true) })
  assert.equal((await t.svc.ingest(snap(BASE))).code, 200)
  assert.deepEqual([t.statuses()[1], t.statuses()[2], t.statuses()[4]], ['requested', 'requested', 'notified'])
  const s = await t.fulfillment.summary()
  assert.equal(s.baselineUpdated, 1)
  assert.equal(s.baselineSkipped, 2)
  assert.equal(s.auditRows, 1) // only the row that really changed is in the audit
})

test('after the baseline, newly on-Plex requests are only logged; status never changes', async () => {
  const t = await setup({ baselineMax: 10 })
  await t.svc.ingest(snap(BASE))
  const statusesAfterBaseline = JSON.stringify(t.statuses())
  const calls = t.markCalls.length
  // item 5 (tmdb 999) now appears in Plex
  await t.svc.ingest(snap([...BASE, plex('m@1', 'movie', { tmdb: '999' })], 2))
  assert.equal(JSON.stringify(t.statuses()), statusesAfterBaseline)
  assert.equal(t.markCalls.length, calls)
  let s = await t.fulfillment.summary()
  assert.equal(s.eventCount, 1)
  assert.equal(s.recentEvents[0].watchlist_item_id, 5)
  await t.svc.ingest(snap([...BASE, plex('m@1', 'movie', { tmdb: '999' })], 3))
  s = await t.fulfillment.summary()
  assert.equal(s.eventCount, 1) // no duplicates
})

test('an error in the follow-up step never fails the ingest and is recorded', async () => {
  const t = await setup({ baselineMax: 10 })
  const bad = makeFulfillment({
    db: writeGuard(t.raw), mode: 'apply', now: () => 1, baselineMax: 10,
    loadRequested: async () => { throw new Error('db down') },
    stateFor: async () => [], markNotified: async () => true,
    log: { info() {}, warn() {} },
  })
  t.svc.setOnApplied(() => bad.afterIngest())
  assert.equal((await t.svc.ingest(snap(BASE))).code, 200)
  assert.equal((await bad.summary()).lastError, 'db down')
})

test('the write guard still blocks every write outside this feature', async () => {
  const t = await setup({ baselineMax: 10 })
  const g = writeGuard(t.raw)
  await assert.rejects(g.run("UPDATE watchlist_items SET status = 'notified'"))
  await assert.rejects(g.run('DELETE FROM notifications'))
  await g.run("INSERT INTO plex_availability_meta (k, v) VALUES ('x', '1') ON CONFLICT(k) DO NOTHING")
})
