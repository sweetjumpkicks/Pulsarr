import { z } from 'zod'

export const PlexAvailabilityStateSchema = z
  .object({
    state: z.enum(['on_plex', 'not_on_plex', 'unverified']),
    reason: z
      .enum([
        'not_applied',
        'no_snapshot',
        'stale',
        'no_identifiers',
        'conflict',
      ])
      .optional(),
    stale: z.boolean().optional(),
  })
  .meta({
    id: 'PlexAvailability',
    description:
      'Whether the item is currently on Plex. Informational only; request status is unchanged.',
  })

export const PlexAvailabilityCountersSchema = z
  .object({
    total: z.number(),
    on_plex: z.number(),
    not_on_plex: z.number(),
    unverified: z.number(),
    staleData: z.boolean(),
    mode: z.enum(['off', 'dry-run', 'apply']),
    lastSuccessAt: z.string().nullable(),
    lastError: z.string().nullable(),
  })
  .meta({ id: 'PlexAvailabilityCounters' })

export const PlexAvailabilityCountersQuerySchema = z.object({
  days: z.coerce.number().int().min(0).max(3650).default(0),
})

export const PlexAvailabilityCountersResponseSchema = z.object({
  success: z.boolean(),
  counters: PlexAvailabilityCountersSchema,
})

export const PlexFulfillmentSummarySchema = z
  .object({
    baselineEnabled: z.boolean(),
    baselineMax: z.number(),
    baselineCompletedAt: z.string().nullable(),
    baselineUpdated: z.number(),
    baselineSkipped: z.number(),
    baselineError: z.string().nullable(),
    baselineBlocked: z.string().nullable(),
    lastError: z.string().nullable(),
    auditRows: z.number(),
    eventCount: z.number(),
    recentEvents: z.array(
      z.object({
        id: z.number(),
        title: z.string(),
        userId: z.number().nullable(),
        detectedAt: z.string(),
      }),
    ),
  })
  .meta({ id: 'PlexFulfillmentSummary' })

export const PlexFulfillmentSummaryResponseSchema = z.object({
  success: z.boolean(),
  fulfillment: PlexFulfillmentSummarySchema,
})

export const PlexFulfillmentPlanSchema = z
  .object({
    blocked: z.string().nullable(),
    count: z.number(),
    sample: z.array(
      z.object({ id: z.number(), title: z.string(), userId: z.number() }),
    ),
  })
  .meta({ id: 'PlexFulfillmentPlan' })

export const PlexFulfillmentPlanResponseSchema = z.object({
  success: z.boolean(),
  plan: PlexFulfillmentPlanSchema,
})
