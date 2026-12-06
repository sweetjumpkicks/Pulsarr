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
// The single file allowed to change a request's status. It is checked separately below.
const WRITER = 'src/services/plex-availability/fulfillment-writer.ts'
const all = [...dirs.flatMap(walk), ...files].filter((f) => f !== WRITER)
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
// The status writer may do exactly one thing: call updateWatchlistItem(userId, key, { status: 'notified' }).
{
  const w = readFileSync(join(root, WRITER), 'utf8')
  const code = w.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const calls = code.match(/\.[A-Za-z]+\s*\(/g) ?? []
  const okCalls = ['.updateWatchlistItem(']
  const strange = calls.filter((c) => !okCalls.includes(c.replace(/\s+/g, '')))
  const imports = [...code.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
  if (strange.length) {
    console.log('WRITER has other calls:', strange)
    fail++
  }
  if (imports.length !== 1 || imports[0] !== '@services/database.service.js') {
    console.log(
      'WRITER imports are not exactly the database service type:',
      imports,
    )
    fail++
  }
  if (
    !/updateWatchlistItem\(userId, key, \{ status: 'notified' \}\)/.test(code)
  ) {
    console.log('WRITER does not make the one expected call')
    fail++
  }
  if (
    /notif[a-z]*Service|sendNotification|fan-?out|apprise|discord|webhook/i.test(
      code.replace(/'notified'/g, ''),
    )
  ) {
    console.log('WRITER mentions a notification path')
    fail++
  }
}
// No file in this feature may import the notification services at all.
for (const f of all) {
  const src = readFileSync(join(root, f), 'utf8')
  if (/from\s+'[^']*notification/i.test(src)) {
    console.log('NOTIFICATION IMPORT', f)
    fail++
  }
}
console.log(all.length, 'files scanned; flags:', fail)
process.exit(fail ? 1 : 0)
