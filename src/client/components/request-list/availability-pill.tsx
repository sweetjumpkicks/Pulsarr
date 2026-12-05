import { StatusPill } from '@/components/status-pill'
import {
  AVAILABILITY_LABELS,
  AVAILABILITY_TONES,
  availabilityDetail,
  type PlexAvailability,
} from '@/lib/plex-availability'

/** Separate from the request status pill: availability never replaces it. */
export function AvailabilityPill({
  availability,
}: {
  availability?: PlexAvailability
}) {
  if (!availability) return null
  return (
    <span title={availabilityDetail(availability)}>
      <StatusPill
        tone={AVAILABILITY_TONES[availability.state]}
        label={AVAILABILITY_LABELS[availability.state]}
      />
    </span>
  )
}
