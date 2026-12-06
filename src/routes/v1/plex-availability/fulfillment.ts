import { ErrorSchema } from '@schemas/common/error.schema.js'
import {
  PlexFulfillmentPlanResponseSchema,
  PlexFulfillmentSummaryResponseSchema,
} from '@schemas/plex-availability/plex-availability.schema.js'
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
          'Whether auto-complete is on, what it last did, and anything that stopped it. Read-only.',
        response: {
          200: PlexFulfillmentSummaryResponseSchema,
          500: ErrorSchema,
        },
        tags: ['Plex Availability'],
      },
    },
    async (request, reply) => {
      try {
        return {
          success: true,
          fulfillment: await fastify.plexFulfillment.summary(),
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
        summary: 'Preview auto-complete',
        operationId: 'getPlexFulfillmentPlan',
        description:
          'Which requests auto-complete would mark completed right now. A preview only; nothing changes.',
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
