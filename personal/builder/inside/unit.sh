#!/bin/sh
# Network off, after install.sh. Upstream's web unit tests (no browser).
set -eu
cd /work/src/apps/web
PATH="/work/src/node_modules/.bin:$PATH" exec vp test run --project unit --reporter=dot
