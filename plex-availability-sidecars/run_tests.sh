#!/bin/sh
# Python tests for the sidecars. Mocks only; never contacts Plex. Needs python3 (3.12+) and openssl.
set -e
cd "$(dirname "$0")/tests"
python3 -m unittest test_gateway test_worker test_compose
