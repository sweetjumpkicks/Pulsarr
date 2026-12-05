# What enabling `skipIfExistsOnPlex` would do (explanation only; nothing was changed)

Sources: Pulsarr v0.7.0 release notes, PR #1469 and #1447, issue #1468, environment variable reference. Items marked UNVERIFIED need
section D of `scripts/verify-readonly.sh` (or your installed source) to confirm.

## What it does
- When a request is processed (new watchlist item or the periodic reconciliation), Pulsarr asks the Plex servers it can reach whether the
  title already exists. If so, routing ends with the outcome `exists-on-plex` and the item is NOT added to Radarr/Sonarr.
- Since PR #1469 that check runs before existing-library handling and before approval records are completed.
- The primary (owner) token does the check, from inside Pulsarr. It uses the existing Plex client code, not our sidecars.

## Effect on request tracking
1. Items skipped this way never reach Arr, so they can never become `grabbed` or `notified` through Arr. Their `watchlist_items.status`
   stays at whatever it was (typically pending or requested). UNVERIFIED which one.
2. No history rows, timestamps or notifications are created for the skipped item (nothing is acquired). Existing rows stay as they are.
3. PR #1447 clears any "failed to add" flag for `exists-on-plex` items, so they do not show under Approvals -> Failed to Add.
4. Requests that are already stuck as "requested" are only re-evaluated when reconciliation processes them again. Whether it changes
   their status is UNVERIFIED. The setting is designed to prevent future downloads, not to repair old rows.
5. Bug history: v0.19.5 skipped the check by mistake (issue #1468), fixed in v0.19.6. v1.2.0 includes the fix.

## How it relates to this project
- It is complementary, not a substitute. It stops Arr additions for content already on Plex, but it shows nothing in the dashboard,
  does nothing for historical rows, and leaves no record that the title is on Plex.
- Our availability badge works whether it is on or off. With it on, more requests will sit as "requested" while showing "On Plex".
- Because it runs inside Pulsarr with the owner token, enabling it does not add any isolation or Plex write risk beyond today's behaviour.

## Recommendation
Leave it unchanged until the dry run report is reviewed. Then decide whether you want future requests for titles you already own to be
skipped silently. Note: with no automated downloads on your side, this setting only affects whether Pulsarr tries to send those requests to Radarr/Sonarr.
