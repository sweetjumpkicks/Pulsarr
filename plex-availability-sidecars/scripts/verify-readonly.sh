#!/bin/sh
# READ-ONLY. Run inside the Pulsarr container terminal (CasaOS -> Pulsarr -> Terminal):   sh verify-readonly.sh
# Writes nothing. Never prints environment variables, tokens or config values (section J greps two setting names only).
# Paste the whole output back to Claude. It contains no secrets.
set +e
echo "== A. runtime"; id; (bun --version 2>/dev/null || node --version 2>/dev/null) | head -1
ls -ld /app/data; df -h /app/data 2>/dev/null | tail -1
echo; echo "== B. build fingerprint (compare with CI)"
( cd /app/dist && find . -type f \( -name '*.js' -o -name '*.mjs' \) | LC_ALL=C sort | xargs sha256sum | sha256sum )
echo "files: $(find /app/dist -type f | wc -l)"
echo; echo "== C. migration tooling"
ls /app 2>/dev/null | head -30
echo "knex mentions in package.json: $(grep -c knex /app/package.json 2>/dev/null)"
find /app -path /app/node_modules -prune -o -type f -path '*migrations*' -name '*.js' -print 2>/dev/null | LC_ALL=C sort | tail -3
grep -rIl "knex_migrations\|migrate.latest\|\.migrate\." /app/dist --include=*.js 2>/dev/null | head -3
echo; echo "== D. what status does an exists-on-plex item end with"
grep -rn "exists-on-plex" /app/dist --include=*.js 2>/dev/null | cut -c1-220 | head -15
echo; echo "== E. dashboard recent-requests query"
f=$(grep -rl "getRecentRequests" /app/dist --include=*.js 2>/dev/null | head -3); echo "$f"
for x in $f; do echo "--- $x"; grep -n "getRecentRequests" -A70 "$x" | cut -c1-180 | head -110; done
echo; echo "== F. pipeline / requested-count stats"
grep -rln "request_to_ready\|requested_count\|status_distribution\|getWatchlistStatusDistribution" /app/dist --include=*.js 2>/dev/null | head -5
g=$(grep -rl "request_to_ready" /app/dist --include=*.js 2>/dev/null | head -1)
[ -n "$g" ] && grep -n "status_distribution\|statusDistribution\|getStatusDistribution" "$g" | cut -c1-200 | head -10
echo; echo "== G. watchlist guid format"
sed -n '1,70p' /app/dist/utils/guid-handler.js 2>/dev/null | cut -c1-170
echo; echo "== H. how an existing public route bypasses API-key auth (header names only)"
grep -rn -i "x-pulsarr-secret\|webhook.*secret" /app/dist --include=*.js 2>/dev/null | cut -c1-200 | head -8
echo; echo "== I. frontend assets and sourcemaps"
ls /app/dist 2>/dev/null | head -30; find /app/dist -name '*.map' 2>/dev/null | head -3; ls /app/dist/client 2>/dev/null | head -10
echo; echo "== J. (optional) current skipIfExistsOnPlex setting"
printf 'Pulsarr API key (typing is hidden; press Enter to skip): '
stty -echo 2>/dev/null; read KEY; stty echo 2>/dev/null; echo
if [ -n "$KEY" ]; then
  curl -s -m 10 -H "X-API-Key: $KEY" http://localhost:3003/v1/config 2>/dev/null | grep -o '"\(skipIfExistsOnPlex\|plexExistenceScope\)"[^,}]*'
fi
unset KEY
echo; echo "== done"
