#!/bin/sh
# Network off, after install.sh. Lints and type-checks the files given: the ones the fork changed.
set -eu
cd /work/src
PATH="$PWD/node_modules/.bin:$PATH" exec effect-tsgo vp check "$@"
