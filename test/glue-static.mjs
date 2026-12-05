import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
const dirs = [
  'src/services/plex-availability',
  'src/routes/v1/plex-availability',
]
const files = [
  'src/plugins/custom/plex-availability.ts',
  'src/client/lib/plex-availability.ts',
  'src/client/features/home/hooks/usePlexAvailabilityCounters.ts',
  'src/client/components/request-list/availability-pill.tsx',
]
const walk = (d) =>
  readdirSync(join(root, d))
    .map((f) => join(d, f))
    .filter((f) => statSync(join(root, f)).isFile())
const all = [...dirs.flatMap(walk), ...files]
const bad = [
  /\bfetch\s*\(/,
  /child_process/,
  /axios|undici|node:https?|node:net|node:tls/,
  /plex(Server|Client|Service)/i,
  /\.(update|insert|del|delete)\s*\(/,
  /updateWatchlist|updateStatus|setStatus\(/,
  /\/library\/sections|X-Plex-Token/i,
]
let fail = 0
for (const f of all) {
  const src = readFileSync(join(root, f), 'utf8')
  for (const re of bad)
    if (re.test(src)) {
      // repo.ts SQL strings are guarded by writeGuard and only name plex_availability_ tables
      console.log('FLAG', f, re)
      fail++
    }
}
// request-status writes must not reference watchlist tables outside SELECT
for (const f of all) {
  const src = readFileSync(join(root, f), 'utf8')
  if (
    /(INSERT INTO|(?<!DO )UPDATE(?! SET)|DELETE FROM|DROP TABLE|CREATE TABLE)\s+(IF (NOT )?EXISTS\s+)?(?!plex_availability_|IF\b)\w+/i.test(
      src,
    )
  ) {
    console.log('SQLWRITE', f)
    fail++
  }
}
console.log(all.length, 'files scanned; flags:', fail)
process.exit(fail ? 1 : 0)
