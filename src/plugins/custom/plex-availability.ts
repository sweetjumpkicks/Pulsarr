import { readFile } from 'node:fs/promises'
import { knexDb } from '@services/plex-availability/knex-db.js'
import { dropSchema } from '@services/plex-availability/repo.js'
import { makeService, type Mode } from '@services/plex-availability/service.js'
import { loadWatchlist } from '@services/plex-availability/watchlist-loader.js'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'

export type PlexAvailabilityService = ReturnType<typeof makeService>

type EnvMode = Mode | 'purge'

function readMode(value: string | undefined): EnvMode {
  const v = (value ?? 'off').trim().toLowerCase()
  return v === 'dry-run' || v === 'apply' || v === 'purge' ? v : 'off'
}

/**
 * Plex availability is a passive consumer: an external worker pushes snapshots
 * to /v1/plex-availability/ingest, and this plugin only stores them in its own
 * `plex_availability_*` tables and reads `watchlist_items` to compute a label.
 * It never calls Plex and never changes request status.
 *
 * PLEX_AVAILABILITY_MODE: off (default) | dry-run | apply | purge
 * `purge` drops the two feature tables and then behaves as off.
 */
const plexAvailabilityPlugin: FastifyPluginAsync = async (fastify) => {
  const mode = readMode(process.env.PLEX_AVAILABILITY_MODE)
  const db = knexDb(fastify.db.knex)

  if (mode === 'purge') {
    await dropSchema(db)
    fastify.log.warn('Plex availability tables dropped (purge mode)')
  }

  const service = makeService({
    db,
    mode: mode === 'purge' ? 'off' : mode,
    now: () => Date.now(),
    loadWatchlist: () => loadWatchlist(fastify.db.knex),
    staleAfterMs:
      Math.max(
        1,
        Number(process.env.PLEX_AVAILABILITY_STALE_MINUTES ?? '15') || 15,
      ) * 60_000,
  })
  await service.init()

  async function readSecret(): Promise<string | null> {
    const file = process.env.PLEX_AVAILABILITY_SECRET_FILE
    if (!file) return null
    try {
      const value = (await readFile(file, 'utf8')).trim()
      return value.length >= 16 ? value : null
    } catch {
      return null
    }
  }

  fastify.decorate('plexAvailability', service)
  fastify.decorate('plexAvailabilityMode', mode === 'purge' ? 'off' : mode)
  fastify.decorate('plexAvailabilitySecret', readSecret)
}

export default fp(plexAvailabilityPlugin, {
  name: 'plex-availability',
  dependencies: ['database'],
})

declare module 'fastify' {
  interface FastifyInstance {
    plexAvailability: PlexAvailabilityService
    plexAvailabilityMode: Mode
    plexAvailabilitySecret: () => Promise<string | null>
  }
}
