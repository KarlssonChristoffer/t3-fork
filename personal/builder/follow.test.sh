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
mkdir "$4/dist"; [ ! -e "$T/locked" ] || { mkdir "$4/dist/deep"; touch "$4/dist/deep/f"; chmod 555 "$4/dist/deep"; [ "$(cat "$T/locked")" != fail ] || exit 1; }
git -C "$1" show "$2:app.txt" > "$4/dist/index.html"
P
cat > "$t/seal.mjs" <<'P'
import fs from "node:fs";
const [, , , dist, version] = process.argv;
if (fs.existsSync(`${process.env.T}/noseal`)) process.exit(1);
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

# --- found in the security review of 2026-12-25
commit app.txt "$(printf 'top\nby hand\nbottom')"; printf 'top\nby hand\nbottom\n' > "$t/up/app.txt"
printf 'personal/** export-ignore\n*.sh text eol=crlf\napp.txt merge=union conflict-marker-size=20\n' > "$t/up/.gitattributes"; nightly 21 "by hand"
own pull -q --no-rebase origin mine; printf '#!/bin/sh\necho hi\n' > "$t/own/personal/run.sh"; cp "$t/own/personal/run.sh" "$t/run.sh"; own add -A; own commit -qm run; own push -q origin HEAD:mine
go; mv "$t/said" "$t/said21"; go; mv "$t/said21" "$t/said"    # the second one fetches what the first one pushed
git -C "$t/data/repo.git" archive refs/heads/mine personal > "$t/tar"
ok "upstream's .gitattributes can't empty or change the scripts that run here" 'said READY && tar -tf "$t/tar" | grep -q personal/run.sh && tar -xOf "$t/tar" personal/run.sh | cmp -s - "$t/run.sh"'
rm "$t/answer"; commit app.txt "$(printf 'top\nmine\nbottom')"; go; nightly 22 theirs
go; ok "  nor settle a conflict by itself, or hide its markers" 'said "conflict in: app.txt" && [ "$(called claude)" = 1 ] && [ "$(called build)" = 0 ]'
echo good > "$t/answer"; again; go; ok "  (settled)" 'said READY'

nightly 23 "mine and upstream"; mv "$t/releases/v$v.23" "$t/kept"
go; ok "a tag without a release is no problem yet" '[ "$(number behind_since_timestamp_seconds)" = 0 ]'
early=$(($(date +%s) - 11000)); echo "$early" > "$t/data/state/unreleased"
go; ok "  after 3 hours it counts as behind, from the beginning" '[ "$(number behind_since_timestamp_seconds)" = "$early" ]'
mv "$t/kept" "$t/releases/v$v.23"; go; ok "  the release comes: built, and all clear" 'said READY && [ ! -e "$t/data/state/unreleased" ] && [ "$(number behind_since_timestamp_seconds)" = 0 ]'
echo "v$v.23 1000" > "$t/data/state/newest"; go
ok "since when there has been no newer nightly is in the numbers" '[ "$(number newest_nightly_seen_timestamp_seconds)" = 1000 ]'

up tag -d "v$v.23" > /dev/null; page=$(sha256sum "$t/out/$v.22/index.html")
go; ok "a nightly that upstream takes back stays" '[ $rc = 0 ] && said "up to date: $v.23" && [ "$(called build)" = 0 ]'
commit note "after it was taken back"
go; ok "  its code is never published under the older one's name" '[ $rc = 0 ] && [ "$(called build)" = 0 ] && [ "$(sha256sum "$t/out/$v.22/index.html")" = "$page" ] && [ "$(number behind_since_timestamp_seconds)" -gt 0 ]'
ok "  and it doesn't count as a new nightly" '[ "$(number newest_nightly_seen_timestamp_seconds)" = 1000 ]'

nightly 24 "mine and upstream"; touch "$t/noseal"
go; ok "a seal that fails waits like any other failure" '[ $rc = 0 ] && said "FAILED at seal" && [ ! -e "$t/out/$v.24" ]'
go; ok "  and is not tried again at once" '[ "$(called build)" = 0 ]'
rm "$t/noseal"; again; chmod 555 "$t/out"
go; ok "a build that can't be put in its place waits too" '[ $rc = 0 ] && said "FAILED at publish"'; chmod 755 "$t/out"
again; echo fail > "$t/locked"
go; ok "a build with a folder nobody may write to leaves nothing behind" '[ $rc = 0 ] && [ ! -e "$t/data/work" ]'
echo pass > "$t/locked"; again
go; ok "  and one that passes can be thrown away later" 'said READY && [ -w "$t/out/$v.24/deep" ]'; rm "$t/locked"
nightly 25 "mine and upstream"; mkdir -p "$t/data/work/x"; touch "$t/data/work/x/f"; mv "$t/pipeline" "$t/p"; printf '#!/bin/sh\n[ "$1" != clean ] || exit 1\n' > "$t/pipeline"; chmod +x "$t/pipeline"; rm "$t/fork.prom"
"$here/follow.sh" > "$t/said" 2>&1; ok "the numbers are written even when tidying up fails" '[ -s "$t/fork.prom" ]'; mv "$t/p" "$t/pipeline"; go

commit "bad
name.txt" x 2>/dev/null; printf 'theirs' > "$t/up/bad
name.txt"; nightly 26 "mine and upstream"
go; ok "a file name with a line break reaches neither Claude nor the log" '[ $rc = 0 ] && said "unusual characters" && [ "$(called claude)" = 0 ] && ! grep -q "^name.txt" "$t/said" && [ "$(wc -l < "$t/data/state/failed")" = 1 ]'
ok "git doesn't tidy up in the background" '[ "$(git -C "$t/data/repo.git" config gc.auto)" = 0 ] && [ "$(git -C "$t/data/repo.git" config maintenance.auto)" = false ]'

# --- pipeline.sh, with a stand-in for docker
mkdir -p "$t/bin" "$t/src/apps/web" "$t/pw"; git init -q -b m "$t/src"
printf '{\n  "node": "26.15.1",\n  "packageManager": "pnpm@12.26.0"\n}\n' > "$t/src/package.json"; printf '{\n  "playwright": "1.64.1"\n}\n' > "$t/src/apps/web/package.json"
git -C "$t/src" add -A; git -C "$t/src" commit -qm 1; git -C "$t/src" tag v1; echo 1 > "$t/src/a.ts"; git -C "$t/src" add -A; git -C "$t/src" commit -qm 2
cat > "$t/bin/docker" <<'P'
#!/usr/bin/env bash
echo "$*" | head -1 >> "$T/docker"
case "$1 $2" in
  "info "*) echo "$T" ;;
  "ps "*) [ ! -e "$T/running" ] || echo 1 ;;
  "rm "*) rm -f "$T/running" ;;
  "image inspect") [ ! -e "$T/noimage" ] ;;
  "run "*)
    case " $* " in *" -i "*) cat > /dev/null ;; esac
    case "$*" in
      *-export*) cd "$T" && tar -c bin ;;
      *-build*) [ ! -e "$T/long" ] || { touch "$T/running"; for _ in {1..80}; do [ -e "$T/running" ] || exit 137; sleep 0.1; done; } ;;
    esac ;;
esac
P
printf '#!/bin/sh\necho Avail; if [ -e "$T/running" ]; then echo 3G; else echo 50G; fi\n' > "$t/bin/df"
cat > "$t/bin/git" <<'P'
#!/usr/bin/env bash
case "$*" in *"diff "*--name-only*) [ ! -e "$T/nolist" ] || exit 128 ;; esac
exec /usr/bin/git "$@"
P
chmod +x "$t/bin/docker" "$t/bin/git" "$t/bin/df"
pipe() { : > "$t/docker"; rm -rf "${t:?}/pw"; mkdir "$t/pw"; PATH=$t/bin:$PATH FORK_DISK_LOOK=0.2 "$here/pipeline.sh" "$t/src" m v1 "$t/pw" > "$t/said" 2>&1; rc=$?; }
export FORK_API=file://$t/none
pipe; ok "the lint step gets the files that changed" 'grep -q "check.sh a.ts" "$t/docker" && [ "$(cat "$t/pw/step")" = smoke ]'
touch "$t/nolist"; pipe; ok "  and fails when it can't be told which" '[ $rc != 0 ] && [ "$(cat "$t/pw/step")" = check ]'; rm "$t/nolist"
touch "$t/noimage"; pipe
ok "the image is made in a limited container, not with docker build" 'grep "^run.*tools.sh" "$t/docker" | grep -- "--memory 6g" | grep -- "--cpus 4" | grep -q -- "--cap-drop ALL" && ! grep -q "^build" "$t/docker"'
ok "  without install scripts, and the signatures come before anything runs" '[ "$(grep -oE "install --ignore-scripts|audit signatures|cli.js install" "$here/inside/tools.sh" | tr "\n" ,)" = "install --ignore-scripts,audit signatures,cli.js install," ]'
rm "$t/noimage"; touch "$t/long"; pipe
ok "a disk that fills up stops the container" '[ $rc != 0 ] && said "nearly full" && [ "$(cat "$t/pw/step")" = build ] && [ ! -e "$t/running" ]'

[ "$bad" = 0 ] && echo "all ok"; exit "$bad"
