#!/bin/sh
# Deterministic fingerprint of the compiled application. Read-only. The same command runs in CI against the upstream image.
cd /app/dist && find . -type f \( -name '*.js' -o -name '*.mjs' \) | LC_ALL=C sort | xargs sha256sum | sha256sum
