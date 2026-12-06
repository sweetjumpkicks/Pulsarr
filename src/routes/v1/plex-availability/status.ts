import { ErrorSchema } from '@schemas/common/error.schema.js'
import {
  PlexAvailabilityCountersQuerySchema,
  PlexAvailabilityCountersResponseSchema,
} from '@schemas/plex-availability/plex-availability.schema.js'
import { loadWatchlist } from '@services/plex-availability/watchlist-loader.js'
import { logRouteError } from '@utils/route-errors.js'
import type { FastifyPluginAsyncZodOpenApi } from 'fastify-zod-openapi'

const plugin: FastifyPluginAsyncZodOpenApi = async (fastify) => {
  fastify.get(
    '/counters',
    {
      schema: {
        summary: 'Get Plex availability counters',
        operationId: 'getPlexAvailabilityCounters',
        description:
          'Counts watchlist requests that are on Plex, not on Plex, or unverified. Informational only.',
        querystring: PlexAvailabilityCountersQuerySchema,
        response: {
          200: PlexAvailabilityCountersResponseSchema,
          500: ErrorSchema,
        },
        tags: ['Plex Availability'],
      },
    },
    async (request, reply) => {
      try {
        const items = await loadWatchlist(fastify.db.knex, request.query.days)
        const c = await fastify.plexAvailability.counters(items)
        return {
          success: true,
          counters: {
            total: c.total,
            on_plex: c.on_plex,
            not_on_plex: c.not_on_plex,
            unverified: c.unverified,
            staleData: c.staleData,
            mode: c.mode,
            lastSuccessAt: c.lastSuccessAt,
            lastError: c.lastError,
          },
        }
      } catch (error) {
        logRouteError(fastify.log, request, error, {
          message: 'Failed to compute Plex availability counters',
        })
        return reply.internalServerError('Unable to compute counters')
      }
    },
  )

  fastify.get(
    '/report',
    {
      schema: {
        summary: 'Get the last dry-run availability report',
        operationId: 'getPlexAvailabilityReport',
        description:
          'The report saved by the most recent dry-run snapshot, or null.',
        tags: ['Plex Availability'],
      },
    },
    async (request, reply) => {
      try {
        return {
          success: true,
          report: await fastify.plexAvailability.report(),
        }
      } catch (error) {
        logRouteError(fastify.log, request, error, {
          message: 'Failed to read Plex availability report',
        })
        return reply.internalServerError('Unable to read report')
      }
    },
  )
}

export default plugin
