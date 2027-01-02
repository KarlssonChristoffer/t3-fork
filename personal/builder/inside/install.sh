#!/bin/sh
# Network on. check.sh also checks the fork's changes to both mobile clients.
set -eu
cd /work/src
export VP_GIT_HOOKS=0 # the root "prepare" script would set up git hooks, and there is no git here
pnpm install --frozen-lockfile --reporter=append-only \
  --filter=t3... --filter=@t3tools/web... --filter=@t3tools/desktop... --filter=@t3tools/scripts... \
  --filter=@t3tools/mobile... --filter=@t3tools/mobile-nitro... --filter=@t3tools/oxlint-plugin-t3code...
