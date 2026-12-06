#!/bin/sh
# Usage: pin-digests.sh <image-ref-prefix> <sha256:digest> <file>
# Replaces the PIN_DIGEST placeholder on the one line that names <image-ref-prefix>. Run once per image.
# Example: pin-digests.sh ghcr.io/me/plex-availability-sidecars sha256:abc... compose/docker-compose.sidecars.yml
set -e
[ $# -eq 3 ] || { echo "usage: $0 <image-prefix> <sha256:digest> <file>" >&2; exit 2; }
case "$2" in sha256:[0-9a-f][0-9a-f]*) ;; *) echo "digest must look like sha256:<hex>" >&2; exit 2;; esac
[ "${#2}" -eq 71 ] || { echo "digest must be 64 hex characters" >&2; exit 2; }
esc=$(printf '%s' "$1" | sed 's/[.[\*^$/]/\\&/g')
sed -i "/image: $esc@sha256:PIN_DIGEST/s/PIN_DIGEST/${2#sha256:}/" "$3"
grep -n "PIN_DIGEST" "$3" || echo "no placeholders left in $3"
