#!/bin/sh
# Network on. Same package set as upstream's "Build JS bundle" job, plus the lint plugin for check.sh; the lockfile may not change.
set -eu
cd /work/src
export VP_GIT_HOOKS=0 # the root "prepare" script would set up git hooks, and there is no git here
pnpm install --frozen-lockfile --reporter=append-only \
  --filter=t3... --filter=@t3tools/web... --filter=@t3tools/desktop... --filter=@t3tools/scripts... \
  --filter=@t3tools/oxlint-plugin-t3code...
