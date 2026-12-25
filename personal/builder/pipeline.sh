#!/usr/bin/env bash
# Builds and tests one commit in throwaway containers. Nothing of upstream's runs outside them, and only the install has a network.
#
#   pipeline.sh REPO COMMIT TAG WORK    leaves the build in WORK/dist, the last step's name in WORK/step, and a picture in WORK/../smoke.png
#   pipeline.sh clean                   removes its own containers and volume, and nobody else's
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/box.sh"
selector=${FORK_SELECTOR-[data-personal-build]}       # something only the fork puts on the page
releases=${FORK_RELEASES:-https://github.com/pingdotgg/t3code/releases/download}
api=${FORK_API:-https://api.github.com/repos/pingdotgg/t3code/releases/tags}

stop() {
  local ids; ids=$(docker ps -aq --filter "label=t3-fork-box=$box")
  [ -z "$ids" ] || xargs docker rm -f <<< "$ids" > /dev/null
}
clean() {
  stop
  [ -z "$(docker volume ls -q --filter "name=^$box\$")" ] || docker volume rm "$box" > /dev/null
}
run() { # run NAME NETWORK SECONDS [docker args...] IMAGE CMD...
  local name=$box-$1 net=$2 limit=$3; shift 3
  timeout -k 20 "$limit" docker run --rm --name "$name" --network "$net" "${limits[@]}" -v "$box:/work" "$@"
}
step() { echo "$1" > "$work/step"; echo "== $(date +%T) $1"; }

[ "${1:-}" != clean ] || { clean; exit; }
repo=$1 commit=$2 tag=$3 work=$4 version=${3#v}

# A container has no limit of its own on the disk, so whatever runs is stopped when Docker's disk gets too full.
docker_disk=$(docker info -f '{{.DockerRootDir}}')
free_gb() { df --output=avail -BG "$docker_disk" | tail -1 | tr -dc 0-9; }
guard_disk() {
  while sleep "${FORK_DISK_LOOK:-5}" && kill -0 $$ 2> /dev/null; do
    [ "$(free_gb)" -ge "${FORK_DISK_FLOOR_GB:-10}" ] || { echo "Docker's disk is nearly full: stopping the build"; stop || true; }
  done
}
free=$(free_gb); [ "$free" -ge 15 ] || { echo "only $free GB free where Docker keeps its data"; echo disk > "$work/step"; exit 1; }
guard_disk >&2 & guard=$!
trap 'kill "$guard" 2> /dev/null || true' EXIT

step image
image=$(FORK_BOX=$box PINS=$work/../pins.txt "$here/image.sh" "$repo" "$commit")

step install
git -C "$repo" archive "$commit" -- . ':(exclude).repos' | run unpack none 300 -i "$image" /opt/fork/unpack.sh
run install bridge 900 "$image" /opt/fork/measure.sh /opt/fork/install.sh

step build
run build none 900 "$image" /opt/fork/measure.sh /opt/fork/build.sh "$version"
mkdir "$work/dist"
# What comes out was made by code we don't trust: at most 300 MB, and only plain files.
run export none 300 "$image" tar -c -C /work/src/apps/web/dist . | head -c 300M |
  { tar -x --no-same-owner --no-same-permissions -C "$work/dist"; cat > /dev/null; }     # tar stops at the end mark; the rest must be read too
odd=$(find "$work/dist" ! -type f ! -type d | head -3)
[ -z "$odd" ] || { echo "the build holds something that is not a plain file: ${odd@Q}"; exit 1; }

step check
git -C "$repo" diff -z --name-only --diff-filter=d "$tag" "$commit" -- '*.ts' '*.tsx' ':(exclude)personal' > "$work/changed"
mapfile -d '' -t changed < "$work/changed"
[ ${#changed[@]} = 0 ] || run check none 900 "$image" /opt/fork/measure.sh /opt/fork/check.sh "${changed[@]}"

step unit
run unit none 1200 "$image" /opt/fork/measure.sh /opt/fork/unit.sh

step smoke
name="t3-$version-linux-x64.tar.gz"
sha=$(curl -fsS -m 60 "$api/$tag" | node -e '
  const asset = JSON.parse(require("fs").readFileSync(0, "utf8")).assets.find((a) => a.name === process.argv[1]);
  process.stdout.write(/^sha256:([0-9a-f]{64})$/.exec(asset.digest)[1]);' "$name")
curl -fsSL -m 900 --retry 3 --max-filesize 1G -o "$work/cli.tar.gz" "$releases/$tag/$name"
echo "$sha  $work/cli.tar.gz" | sha256sum -c --quiet -
# The build takes the place of the official server's own page, which is in the folder client/.
run smoke none 300 -i "$image" sh -c 'mkdir -p /work/smoke/app; tar -xz -C /work/smoke/app --strip-components=1; mv /work/smoke/app/client /work/smoke/official; mkdir /work/smoke/app/client' < "$work/cli.tar.gz"
tar -c -C "$work/dist" . | run smoke none 300 -i "$image" tar -x -C /work/smoke/app/client
rc=0; run smoke none 300 "$image" /opt/fork/measure.sh node /opt/fork/smoke.mjs "$version" /work/smoke/shot.png "$selector" || rc=$?
run smoke none 60 "$image" cat /work/smoke/shot.png | head -c 10M > "$work/../smoke.png" || true
[ "$rc" = 0 ] || exit "$rc"

# Older images of this builder. Another tool version or a change in inside/ made a new one.
docker image ls "$box" --format '{{.Repository}}:{{.Tag}}' | grep -vxF "$image" | xargs -r docker image rm > /dev/null || true
