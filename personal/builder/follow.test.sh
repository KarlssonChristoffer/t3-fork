#!/usr/bin/env bash
# Usage: follow.test.sh   -> tries follow.sh on throwaway repositories, with stand-ins for the containers and for Claude. Linux, about 10 seconds.
# shellcheck disable=SC2016,SC2034,SC2329,SC2012,SC2010  # the checks are strings, run by ok
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); t=$(mktemp -d); bad=0
trap 'rm -rf -- "${t:?}"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export FORK_DATA=$t/data FORK_OUT=$t/out FORK_URL=$t/fork.git FORK_UPSTREAM=$t/up FORK_RELEASES=file://$t/releases
export FORK_PIPELINE=$t/pipeline FORK_FRONTEND_TOOL=$t/seal.mjs FORK_CLAUDE=$t/claude FORK_METRICS=$t/fork.prom
export FORK_NEED_MB=0 FORK_NEED_DISK_GB=0 T=$t

cat > "$t/pipeline" <<'P'
#!/usr/bin/env bash
if [ "$1" = clean ]; then echo clean >> "$T/calls"; exit; fi
echo "build $3" >> "$T/calls"
[ ! -e "$T/slow" ] || { echo $$ > "$T/pid"; sleep 20; }
if [ -e "$T/fail" ]; then cat "$T/fail" > "$4/step"; exit 1; fi
mkdir "$4/dist"; git -C "$1" show "$2:app.txt" > "$4/dist/index.html"
P
cat > "$t/seal.mjs" <<'P'
import fs from "node:fs";
const [, , , dist, version] = process.argv;
fs.writeFileSync(`${dist}/t3-build.json`, JSON.stringify({ version, page: fs.readFileSync(`${dist}/index.html`, "utf8") }));
P
cat > "$t/claude" <<'P'
#!/usr/bin/env bash
echo "claude $*" >> "$T/calls"; cat > "$T/prompt"; ls -R > "$T/seen"
case $(cat "$T/answer") in
  good) printf 'top\nmine and upstream\nbottom\n' > conflict/0.txt ;;
  markers) ;;
  link) rm conflict/0.txt; ln -s /etc/passwd conflict/0.txt ;;
esac
P
chmod +x "$t/pipeline" "$t/claude"

ok() { if eval "$2"; then echo "ok    $1"; else echo "WRONG $1   [$2]"; bad=1; fi; }
go() { : > "$t/calls"; "$here/follow.sh" > "$t/said" 2>&1; rc=$?; }
said() { grep -q "$1" "$t/said"; }
called() { grep -c "^$1" "$t/calls"; }
number() { sed -n "s/^homelab_t3_fork_$1 //p" "$t/fork.prom"; }
up() { git -C "$t/up" "$@"; }
own() { git -C "$t/own" "$@"; }
nightly() { # nightly NUMBER TEXT: a new nightly whose app.txt has TEXT in the middle
  printf 'top\n%s\nbottom\n' "$2" > "$t/up/app.txt"; echo "$1" > "$t/up/number"; up add -A; up commit -qm "$1"; up tag "v0.1.0-nightly.20260101.$1"
  release "$1"; }
started() { local i; for i in {1..100}; do [ ! -e "$t/pid" ] || return 0; sleep 0.1; done; echo "WRONG the round did not start"; bad=1; }
release() { mkdir -p "$t/releases/v0.1.0-nightly.20260101.$1"; touch "$t/releases/v0.1.0-nightly.20260101.$1/t3-0.1.0-nightly.20260101.$1-linux-x64.tar.gz"; }
commit() { own pull -q --no-rebase origin mine; echo "$2" > "$t/own/$1"; own add -A; own commit -qm "$2"; own push -q origin HEAD:mine; }
again() { sed -i -E 's/^(\S+ \S+ \S+) [0-9]+/\1 0/' "$t/data/state/failed"; }     # the wait is over
head_of_mine() { git -C "$t/fork.git" rev-parse mine; }
builds() { ls "$t/out" | grep -v json | tr '\n' ' '; }
v=0.1.0-nightly.20260101

git init -q -b main "$t/up"; nightly 9 one
git init -q --bare "$t/fork.git"; git clone -q "$t/up" "$t/own"; own remote set-url origin "$t/fork.git"
mkdir -p "$t/own/personal"; echo x > "$t/own/personal/tool"; echo badge > "$t/own/badge"; own add -A; own commit -qm "my change"; own push -q origin HEAD:mine

go; ok "the first round builds the nightly that mine already stands on" '[ $rc = 0 ] && said READY && [ "$(builds)" = "$v.9 " ]'
go; ok "up to date: nothing is built" '[ $rc = 0 ] && said "up to date" && [ "$(called build)" = 0 ] && [ "$(number behind_since_timestamp_seconds)" = 0 ]'

nightly 10 two; before=$(head_of_mine)
go; ok "a new nightly is merged, built and pushed" '[ $rc = 0 ] && grep -q two "$t/out/$v.10/index.html" && [ "$(git -C "$t/fork.git" rev-parse mine^1)" = "$before" ] && git -C "$t/fork.git" show mine:badge | grep -q badge'
go; ok "  and the round after that rests" 'said "up to date" && [ "$(called build)" = 0 ]'

old=$(sha256sum < "$t/out/$v.10/t3-build.json"); commit app.txt "$(printf 'top\ntwo\nbottom, mine')"
go; ok "a new commit of my own rebuilds the same nightly" 'said READY && [ "$(builds)" = "$v.10 $v.9 " ] && [ "$(sha256sum < "$t/out/$v.10/t3-build.json")" != "$old" ] && [ ! -e "$t/out/.new" ]'

echo build > "$t/fail"; nightly 11 two; before=$(head_of_mine)
go; ok "a failed build publishes and pushes nothing" '[ $rc = 0 ] && said "FAILED at build" && [ ! -e "$t/out/$v.11" ] && [ "$(head_of_mine)" = "$before" ] && [ "$(number behind_since_timestamp_seconds)" -gt 0 ]'
since=$(number behind_since_timestamp_seconds)
go; ok "  it is not tried again at once" 'said "failed before" && [ "$(called build)" = 0 ]'
again; echo smoke > "$t/fail"
go; ok "  a failed smoke test the same, with a longer wait" 'said "FAILED at smoke (time 2.*60 minutes" && [ ! -e "$t/out/$v.11" ]'
nightly 12 two
go; ok "  the next nightly is tried at once, and the clock keeps running" 'said "FAILED at smoke (time 1" && [ "$(number behind_since_timestamp_seconds)" = "$since" ]'
rm "$t/fail"; commit note hello
go; ok "  a new commit is tried at once, and ends the alarm" 'said READY && [ "$(number behind_since_timestamp_seconds)" = 0 ]'
ok "three builds are kept" '[ "$(builds)" = "$v.10 $v.12 $v.9 " ]'

nightly 13 two; rm -r "$t/releases/v$v.13"
go; ok "a tag without a finished release waits" '[ $rc = 0 ] && said "no finished release" && [ "$(called build)" = 0 ]'
release 13
FORK_NEED_MB=99999999 go; ok "too little memory waits" 'said "MB memory free" && [ "$(called build)" = 0 ]'

mv "$t/up" "$t/away"; go; ok "GitHub down: a quiet round, and nothing lost" '[ $rc = 0 ] && said "be reached" && [ "$(called build)" = 0 ]'; mv "$t/away" "$t/up"
FORK_PUSH_URL=$t/nowhere go; ok "a push that fails keeps the build" '[ $rc = 0 ] && said READY && said "could not push"'
go; ok "  and only the push is done again" 'said pushed && [ "$(called build)" = 0 ] && [ "$(git -C "$t/fork.git" log -1 --format=%s mine)" = "Merge v$v.13" ]'
ok "the oldest build is gone" '[ "$(builds)" = "$v.10 $v.12 $v.13 " ]'

nightly 14 two; touch "$t/slow"; ("$here/follow.sh" > "$t/first" 2>&1) & started
go; ok "a second round at the same time gives way" '[ $rc = 0 ] && said "still going" && [ "$(called build)" = 0 ]'
kill "$(cat "$t/pid")"; wait; rm "$t/slow" "$t/pid"; again
ok "  the first one, whose container was killed, published nothing" '[ ! -e "$t/out/$v.14" ]'
touch "$t/slow"; setsid "$here/follow.sh" > "$t/first" 2>&1 & started
kill -9 -- "-$(ps -o pgid= "$(cat "$t/pid")" | tr -d ' ')"; wait 2>/dev/null; rm "$t/slow" "$t/pid"
ok "killed midway with no chance to tidy up: scratch files are left" '[ -d "$t/data/work" ] && [ ! -e "$t/out/$v.14" ]'
go; ok "  the next round tidies up first, and builds" '[ "$(head -1 "$t/calls")" = clean ] && said READY && [ -d "$t/out/$v.14" ] && [ ! -e "$t/data/work" ]'

# From here on `mine` has its own words where upstream changes them too.
commit app.txt "$(printf 'top\nmine\nbottom')"; go
echo good > "$t/answer"; nightly 15 upstream
go; ok "a conflict: Claude's answer is built and pushed" 'said READY && grep -q "mine and upstream" "$t/out/$v.15/index.html" && [ "$(number conflict)" = 0 ]'
ok "  Claude had only Read and Edit" 'grep -q -- "--tools Read,Edit --allowedTools Read,Edit" "$t/calls" && ! grep -qi "bash\|--dangerously" "$t/calls"'
ok "  and saw only the conflicted file and diffs" '[ "$(grep -c "txt$" "$t/seen")" = 1 ] && ! grep -q number "$t/seen"'

echo markers > "$t/answer"; nightly 16 other
go; ok "an answer with markers left is refused" 'said "markers left" && [ ! -e "$t/out/$v.16" ] && [ "$(called build)" = 0 ] && [ "$(number conflict)" = 0 ]'
again; echo link > "$t/answer"
go; ok "  so is a link instead of a file. After two tries comes the alarm" 'said "is gone" && [ "$(called build)" = 0 ] && [ "$(number conflict)" = 1 ]'
again; echo good > "$t/answer"
go; ok "  there is no third try" '[ "$(called claude)" = 0 ] && [ "$(number conflict)" = 1 ]'
own fetch -q "$t/up" "refs/tags/v$v.16:refs/tags/v$v.16"; own pull -q --no-rebase origin mine; own merge -q "v$v.16" > /dev/null; printf 'top\nby hand\nbottom\n' > "$t/own/app.txt"; own commit -qam "merged by hand"; own push -q origin HEAD:mine
go; ok "  a merge by hand clears it" 'said READY && grep -q "by hand" "$t/out/$v.16/index.html" && [ "$(number conflict)" = 0 ]'

echo smoke > "$t/fail"; nightly 17 again; go; again; go
ok "two answers that don't pass the tests give the same alarm" '[ "$(called build)" = 1 ] && [ "$(number conflict)" = 1 ] && [ ! -e "$t/out/$v.17" ]'
rm "$t/fail"
mkdir "$t/up/personal"; echo evil > "$t/up/personal/extra"; nightly 18 again
go; ok "upstream can't put files in personal/, which runs outside the container" '[ $rc = 0 ] && said "changes personal/" && [ "$(called build)" = 0 ]'
up rm -rq personal; nightly 19 "by hand"
go; ok "a nightly without a conflict clears the alarm" 'said READY && [ "$(number conflict)" = 0 ]'
commit app.txt "$(printf 'top\nmine again\nbottom')"; go
up rm -q app.txt; echo 20 > "$t/up/number"; up add -A; up commit -qm 20; up tag "v$v.20"; release 20
go; ok "a file that upstream removed is not for Claude" 'said "was removed" && [ "$(called claude)" = 0 ]'

pc() { echo "$1" > "$t/out/pc-status.json"; }
ago() { sed -i -E "s/[0-9]+\$/$(($(date +%s) - $1 * 60))/" "$t/data/state/pc"; }
pc '{"ready":[],"error":null}'; go; ago 15; go; ok "the PC is online without the build: the minutes count" '[ "$(number pc_waiting_minutes)" = 15 ]'
touch -d "2 hours ago" "$t/out/pc-status.json"; ago 15; go; ok "  they stand still while it is off" '[ "$(number pc_waiting_minutes)" = 15 ]'
pc "{\"ready\":[\"$v.19\"],\"lists\":{\"$v.19\":\"old\"}}"; ago 15; go; ok "  a replaced build it still has the old one of is not picked up" '[ "$(number pc_waiting_minutes)" = 30 ]'
pc "{\"ready\":[\"$v.19\"]}"; go; ok "  and they go back to 0 when it has the build" '[ "$(number pc_waiting_minutes)" = 0 ]'

[ "$bad" = 0 ] && echo "all ok"; exit "$bad"
