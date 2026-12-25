#!/usr/bin/env bash
# Builds and tests one commit in throwaway containers. Nothing of upstream's runs outside them, and only the install has a network.
#
#   pipeline.sh REPO COMMIT TAG WORK    leaves the build in WORK/dist, the last step's name in WORK/step, and a picture in WORK/../smoke.png
#   pipeline.sh clean                   removes its own containers and volume, and nobody else's
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
box=${FORK_BOX:-t3-fork-nightly}
selector=${FORK_SELECTOR-[data-personal-build]}       # something only the fork puts on the page
releases=${FORK_RELEASES:-https://github.com/pingdotgg/t3code/releases/download}
api=${FORK_API:-https://api.github.com/repos/pingdotgg/t3code/releases/tags}

clean() {
  local ids; ids=$(docker ps -aq --filter "label=t3-fork-box=$box")
  [ -z "$ids" ] || xargs docker rm -f <<< "$ids" > /dev/null
  [ -z "$(docker volume ls -q --filter "name=^$box\$")" ] || docker volume rm "$box" > /dev/null
}
run() { # run NAME NETWORK SECONDS [docker args...] IMAGE CMD...
  local name=$box-$1 net=$2 limit=$3; shift 3
  timeout -k 20 "$limit" docker run --rm --init --name "$name" --label "t3-fork-box=$box" --network "$net" \
    --memory 6g --memory-swap 6g --cpus 4 --cpu-shares 64 --pids-limit 1000 --ulimit fsize=2147483648 \
    --cap-drop ALL --security-opt no-new-privileges --oom-score-adj 500 --shm-size 512m --log-driver none -v "$box:/work" "$@"
}
step() { echo "$1" > "$work/step"; echo "== $(date +%T) $1"; }

[ "${1:-}" != clean ] || { clean; exit; }
repo=$1 commit=$2 tag=$3 work=$4 version=${3#v}

step image
image=$(FORK_BOX=$box PINS=$work/../pins.txt "$here/image.sh" "$repo" "$commit")

step install
free=$(df --output=avail -BG "$(docker info -f '{{.DockerRootDir}}')" | tail -1 | tr -dc 0-9)
[ "$free" -ge 15 ] || { echo "only $free GB free where Docker keeps its data"; exit 1; }
git -C "$repo" archive "$commit" -- . ':(exclude).repos' | run unpack none 300 -i "$image" /opt/fork/unpack.sh
run install bridge 900 "$image" /opt/fork/measure.sh /opt/fork/install.sh

step build
run build none 900 "$image" /opt/fork/measure.sh /opt/fork/build.sh "$version"
mkdir "$work/dist"
# What comes out was made by code we don't trust: at most 300 MB, and only plain files.
run export none 300 "$image" tar -c -C /work/src/apps/web/dist . | head -c 300M |
  { tar -x --no-same-owner --no-same-permissions -C "$work/dist"; cat > /dev/null; }     # tar stops at the end mark; the rest must be read too
odd=$(find "$work/dist" ! -type f ! -type d | head -3)
[ -z "$odd" ] || { echo "the build holds something that is not a plain file: $odd"; exit 1; }

step check
mapfile -t changed < <(git -C "$repo" diff --name-only --diff-filter=d "$tag" "$commit" -- '*.ts' '*.tsx' ':(exclude)personal')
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
