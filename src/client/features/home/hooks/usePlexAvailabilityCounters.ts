import { $api } from '@/lib/tanstackApi'

/** Counters for the same `days` range as the pipeline card. Never changes request data. */
export function usePlexAvailabilityCounters(days: number) {
  const query = $api.useQuery(
    'get',
    '/v1/plex-availability/counters',
    { params: { query: { days } } },
    { refetchInterval: 60_000 },
  )
  const counters = query.data?.counters
  // "off" means the feature is not installed, so the dashboard shows nothing extra.
  return counters && counters.mode !== 'off' ? counters : undefined
}
