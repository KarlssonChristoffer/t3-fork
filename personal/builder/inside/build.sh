#!/bin/sh
# Network off. $1 = version. Mirrors upstream's release build of apps/web, then its nightly icons.
set -eu
cd /work/src
# The four public Clerk/relay values: upstream's own defaults, the same ones the official nightly carries.
set -a; . ./.env.example; set +a
export APP_VERSION="$1" T3CODE_DESKTOP_UPDATE_REPOSITORY=pingdotgg/t3code
# Source maps are deleted before release anyway; not making them saves memory.
export T3CODE_WEB_SOURCEMAP="${T3CODE_WEB_SOURCEMAP:-0}"
# Without these two the bundler's peak varies between 4.6 and 5.8 GB; with them it stays under 5.
export MIMALLOC_PURGE_DELAY=0 NODE_OPTIONS=--max-old-space-size=1536
unset VITE_HTTP_URL VITE_WS_URL VITE_RELEASE_CHANNEL
( cd apps/web && rm -rf dist && node_modules/.bin/vp build )
case "$1" in *-nightly.*) brand=nightly ;; *) brand=production ;; esac
node scripts/apply-web-brand-assets.ts "$brand" apps/web/dist
find apps/web/dist -name '*.map' -delete
test -s apps/web/dist/index.html
grep -rqF "$1" apps/web/dist/assets || { echo "version $1 is not in the build" >&2; exit 1; }
