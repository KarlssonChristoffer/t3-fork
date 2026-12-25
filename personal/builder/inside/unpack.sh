#!/bin/sh
# Unpacks upstream's source from the tar on stdin.
set -eu
mkdir -p /work/src /work/home; tar -x -C /work/src
