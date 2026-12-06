import { PROBE_RATE_LIMIT } from '@root/plugins/external/rate-limit.js'
import { logRouteError } from '@utils/route-errors.js'
import { safeSecretCompare } from '@utils/webhook-secret.js'
import type { FastifyPluginAsyncZodOpenApi } from 'fastify-zod-openapi'
import { z } from 'zod'

const MAX_BODY_BYTES = 16 * 1024 * 1024

const plugin: FastifyPluginAsyncZodOpenApi = async (fastify) => {
  fastify.post(
    '/ingest',
    {
      // Public to the session check, authenticated by the shared secret below.
      config: {
        public: true,
        // The worker posts about once per five minutes, well under this cap
        rateLimit: { ...PROBE_RATE_LIMIT },
      },
      bodyLimit: MAX_BODY_BYTES,
      schema: {
        summary: 'Receive a Plex availability snapshot',
        operationId: 'ingestPlexAvailability',
        description:
          'Used by the external availability worker. Requires the X-Availability-Secret header.',
        body: z.any(),
        tags: ['Plex Availability'],
      },
    },
    async (request, reply) => {
      try {
        const secret = await fastify.plexAvailabilitySecret()
        if (!secret) return reply.code(503).send({ error: 'not_configured' })
        if (
          !safeSecretCompare(request.headers['x-availability-secret'], secret)
        ) {
          return reply.code(401).send({ error: 'unauthorized' })
        }
        const result = await fastify.plexAvailability.ingest(request.body)
        return reply.code(result.code).send(result.body)
      } catch (error) {
        logRouteError(fastify.log, request, error, {
          message: 'Failed to ingest Plex availability snapshot',
        })
        return reply.code(500).send({ error: 'internal' })
      }
    },
  )
}

export default plugin
