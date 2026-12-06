import { ErrorSchema } from '@schemas/common/error.schema.js'
import {
  PlexFulfillmentPlanResponseSchema,
  PlexFulfillmentSummaryResponseSchema,
} from '@schemas/plex-availability/plex-availability.schema.js'
import { loadTitles } from '@services/plex-availability/watchlist-loader.js'
import { logRouteError } from '@utils/route-errors.js'
import type { FastifyPluginAsyncZodOpenApi } from 'fastify-zod-openapi'

/** Both routes are read-only. Changing anything is done by the feature itself, never by a request. */
const plugin: FastifyPluginAsyncZodOpenApi = async (fastify) => {
  fastify.get(
    '/fulfillment',
    {
      schema: {
        summary: 'Plex fulfilment status',
        operationId: 'getPlexFulfillment',
        description:
          'Baseline result and the requests detected as on Plex (log only). Read-only.',
        response: {
          200: PlexFulfillmentSummaryResponseSchema,
          500: ErrorSchema,
        },
        tags: ['Plex Availability'],
      },
    },
    async (request, reply) => {
      try {
        const s = await fastify.plexFulfillment.summary(50)
        const titles = await loadTitles(
          fastify.db.knex,
          s.recentEvents.map((e) => e.watchlist_item_id),
        )
        return {
          success: true,
          fulfillment: {
            baselineEnabled: s.baselineEnabled,
            baselineMax: s.baselineMax,
            baselineCompletedAt: s.baselineCompletedAt,
            baselineUpdated: s.baselineUpdated,
            baselineSkipped: s.baselineSkipped,
            baselineError: s.baselineError,
            baselineBlocked: s.baselineBlocked,
            lastError: s.lastError,
            auditRows: s.auditRows,
            eventCount: s.eventCount,
            recentEvents: s.recentEvents.map((e) => ({
              id: e.watchlist_item_id,
              title: titles.get(e.watchlist_item_id)?.title ?? '',
              userId: titles.get(e.watchlist_item_id)?.userId ?? null,
              detectedAt: e.detected_at,
            })),
          },
        }
      } catch (error) {
        logRouteError(fastify.log, request, error, {
          message: 'Failed to read Plex fulfilment status',
        })
        return reply.internalServerError('Unable to read fulfilment status')
      }
    },
  )

  fastify.get(
    '/fulfillment/plan',
    {
      schema: {
        summary: 'Preview the quiet baseline',
        operationId: 'getPlexFulfillmentPlan',
        description:
          'Which requests the baseline would move to notified right now. A preview only; nothing changes.',
        response: {
          200: PlexFulfillmentPlanResponseSchema,
          500: ErrorSchema,
        },
        tags: ['Plex Availability'],
      },
    },
    async (request, reply) => {
      try {
        const p = await fastify.plexFulfillment.plan()
        return {
          success: true,
          plan: {
            blocked: p.blocked,
            count: p.candidates.length,
            sample: p.candidates.slice(0, 50).map((c) => ({
              id: c.id,
              title: c.title,
              userId: c.userId,
            })),
          },
        }
      } catch (error) {
        logRouteError(fastify.log, request, error, {
          message: 'Failed to compute Plex fulfilment plan',
        })
        return reply.internalServerError('Unable to compute fulfilment plan')
      }
    },
  )
}

export default plugin
