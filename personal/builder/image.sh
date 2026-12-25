#!/usr/bin/env bash
# Usage: image.sh REPO COMMIT   -> builds (or reuses) the image with the tool versions COMMIT asks for; prints its name.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); repo=$1 commit=$2 pins=${PINS:?}
. "$here/box.sh"
show() { git -C "$repo" show "$commit:$1"; }
node=$(show package.json | sed -nE 's/^ *"node": "([0-9.]+)".*/\1/p' | head -1)
pnpm=$(show package.json | sed -nE 's/^ *"packageManager": "pnpm@([0-9.]+)".*/\1/p')
pw=$(show apps/web/package.json | sed -nE 's/^ *"playwright": "([0-9.]+)".*/\1/p')
[ -n "$node" ] && [ -n "$pnpm" ] && [ -n "$pw" ] || { echo "could not read the tool versions" >&2; exit 1; }
# The digest and hash first seen for a version; if either changes later, the image is not built. pins.txt here holds the first ones.
touch "$pins"
pin() { awk -v name="$1" '$1 == name { print $2; exit }' "$here/pins.txt" "$pins"; }
base="node:$node-trixie-slim"
digest=$(pin "$base")
if [ -z "$digest" ]; then
  digest=$(docker buildx imagetools inspect "$base" --format '{{.Manifest.Digest}}')
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "no digest for $base" >&2; exit 1; }
  echo "$base $digest" >> "$pins"
fi
hash=$(pin "pnpm@$pnpm")
if [ -z "$hash" ]; then
  hash=$(curl -fsS -m 60 "https://registry.npmjs.org/pnpm/$pnpm" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).dist.integrity)')
  [[ $hash == sha512-* ]] || { echo "no hash for pnpm $pnpm" >&2; exit 1; }
  echo "pnpm@$pnpm $hash" >> "$pins"
fi
scripts=$(cat "$0" "$here/box.sh" "$here"/inside/* | sha256sum | cut -c1-8)
name="$box:node$node-pnpm$pnpm-pw$pw-$scripts"
docker image inspect "$name" > /dev/null 2>&1 || {
  # Not `docker build`: that takes no limits here, and a container of ours is stopped and cleaned up like all the others.
  tar -c -C "$here" inside | timeout -k 20 1200 docker run -i --name "$box-image" "${limits[@]}" --network bridge \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID --cap-add SETGID \
    -e "PNPM_VERSION=$pnpm" -e "PNPM_INTEGRITY=$hash" -e "PLAYWRIGHT_VERSION=$pw" "node@$digest" \
    sh -c 'mkdir /opt/fork; tar -x --no-same-owner --strip-components=1 -C /opt/fork; exec sh /opt/fork/tools.sh' >&2
  docker commit --change 'USER node' --change 'WORKDIR /work' --change 'ENV HOME=/work/home CI=true PLAYWRIGHT_BROWSERS_PATH=/opt/browsers pnpm_config_store_dir=/work/store pnpm_config_cache_dir=/work/pnpm-cache' \
    "$box-image" "$name" > /dev/null
  docker rm "$box-image" > /dev/null
}
echo "$name"
