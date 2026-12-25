#!/usr/bin/env bash
# Usage: fetch.sh CACHE VERSION...   -> puts T3's official Linux x64 AppImages in CACHE as <version>.AppImage.
# A file is kept only when its SHA-256 equals the digest GitHub lists for the release.
set -euo pipefail
cache=$1; shift; mkdir -p "$cache"
for version; do
  file="$cache/$version.AppImage" name=T3-Code-Nightly-x86_64.AppImage
  sha=$(curl -fsS "https://api.github.com/repos/pingdotgg/t3code/releases/tags/v$version" | python3 -I -c '
import json, sys
print(next(a["digest"] for a in json.load(sys.stdin)["assets"] if a["name"] == sys.argv[1]).removeprefix("sha256:"))' "$name")
  if ! echo "$sha  $file" | sha256sum -c --quiet - >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$file.part" "https://github.com/pingdotgg/t3code/releases/download/v$version/$name"
    echo "$sha  $file.part" | sha256sum -c --quiet -
    mv "$file.part" "$file"
  fi
  echo "$version ok"
done
