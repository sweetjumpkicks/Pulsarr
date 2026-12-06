import { readFile } from 'node:fs/promises'
import { makeFulfillment } from '@services/plex-availability/fulfillment.js'
import { makeNotifiedWriter } from '@services/plex-availability/fulfillment-writer.js'
import { knexDb } from '@services/plex-availability/knex-db.js'
import { dropSchema, writeGuard } from '@services/plex-availability/repo.js'
import { type Mode, makeService } from '@services/plex-availability/service.js'
import {
  loadRequested,
  loadWatchlist,
} from '@services/plex-availability/watchlist-loader.js'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'

export type PlexAvailabilityService = ReturnType<typeof makeService>
export type PlexFulfillmentService = ReturnType<typeof makeFulfillment>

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
 * `purge` drops the feature tables and then behaves as off.
 *
 * PLEX_AVAILABILITY_BASELINE_MAX (default 0 = off): one-time quiet baseline. When set to N and the mode is
 * `apply`, requests still "requested" that are on Plex are moved to "notified" through Pulsarr's own
 * persistence method, but only if there are at most N of them. Nothing is sent. Afterwards new on-Plex
 * requests are only recorded ("would notify"), never acted on.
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

  const baselineMax = Math.max(
    0,
    Math.floor(Number(process.env.PLEX_AVAILABILITY_BASELINE_MAX ?? '0')) || 0,
  )
  const effectiveMode = mode === 'purge' ? 'off' : mode
  const fulfillment = makeFulfillment({
    db: writeGuard(db),
    mode: effectiveMode,
    now: () => Date.now(),
    baselineMax,
    loadRequested: () => loadRequested(fastify.db.knex),
    stateFor: (items) => service.stateFor(items),
    markNotified: makeNotifiedWriter(fastify.db),
    log: {
      info: (m) => fastify.log.info(`[PLEX_AVAILABILITY] ${m}`),
      warn: (m) => fastify.log.warn(`[PLEX_AVAILABILITY] ${m}`),
    },
  })
  service.setOnApplied(() => fulfillment.afterIngest())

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
  fastify.decorate('plexFulfillment', fulfillment)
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
    plexFulfillment: PlexFulfillmentService
    plexAvailabilityMode: Mode
    plexAvailabilitySecret: () => Promise<string | null>
  }
}
