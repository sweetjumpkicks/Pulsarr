#!/bin/sh
# Runs the TypeScript fulfilment tests against the REAL feature files (copied with `.js` imports rewritten
# to `.ts`, because Node cannot resolve the `.js` spelling the build uses). Needs node 22.5+ (node:sqlite).
set -e
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/.."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/svc"
for f in core repo service fulfillment; do
  sed -E "s#from '(\./[a-z-]+)\.js'#from '\1.ts'#" "$root/src/services/plex-availability/$f.ts" > "$tmp/svc/$f.ts"
done
cp "$here/tests-ts/fulfillment.check.ts" "$tmp/fulfillment.check.ts"
cd "$tmp"
node --experimental-strip-types --no-warnings --test fulfillment.check.ts
