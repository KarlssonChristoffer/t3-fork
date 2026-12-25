#!/usr/bin/env bash
# Usage: run.sh CACHE BUILT FRONTEND FIXTURE OUT SCENARIO...
# Proves in the official Linux desktop app that a folder of our builds works. Runs in a container without network.
#   CACHE     folder with <version>.AppImage files (fetch.sh puts them there, checked)
#   BUILT     folder with one finished apps/web build per version
#   FRONTEND  folder with t3-frontend.mjs and frontend-picker.html, the tool that fills the builds folder
#   FIXTURE   scripts/fixtures/desktop-launch of the repo
#   OUT       gets the pictures and the log
# Environment: BASE = frontend builder image (Node + Playwright), OLD and NEW = versions, NAME, LIMIT (seconds), ALT_BUILT.
#   REAL_FEED=1 NETWORK=bridge lets the app update itself from the real releases; NEW must then be the newest one.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cache=$(realpath "$1") built=$(realpath "$2") frontend=$(realpath "$3") fixture=$(realpath "$4") out=$5; shift 5
name=${NAME:-zz-t3-e2e}
docker build --memory 3g -q -t zz-t3-e2e --build-arg "BASE=$BASE" "$here" >/dev/null
alt=(); [ -z "${ALT_BUILT:-}" ] || alt=(-v "$(realpath "$ALT_BUILT"):/alt:ro")
mkdir -p "$out"
docker run -d --init --name "$name" --network "${NETWORK:-none}" --memory 6g --memory-swap 6g --cpus 4 --cpu-shares 64 \
  --pids-limit 1000 --cap-drop ALL --security-opt no-new-privileges --oom-score-adj 500 --shm-size 512m \
  -e HOME=/tmp/home -e "REAL_FEED=${REAL_FEED:-}" -e "OLD=$OLD" -e "NEW=$NEW" -v "$cache:/cache:ro" -v "$built:/built:ro" "${alt[@]}" \
  -v "$frontend:/frontend:ro" -v "$fixture:/fixture:ro" -v "$here:/e2e:ro" zz-t3-e2e \
  timeout -k 10 "${LIMIT:-900}" node /e2e/desktop.mjs "$@" >/dev/null
trap 'docker rm -f "$name" >/dev/null' EXIT
rc=$(docker wait "$name")
docker logs "$name" 2>&1 | tee "$out/log.txt"
docker cp -q "$name:/tmp/out/." "$out/" || true
docker cp -q "$name:/tmp/app.log" "$out/app.log" || true
exit "$rc"
