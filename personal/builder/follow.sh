#!/usr/bin/env bash
# Keeps a built web frontend of the branch `mine` on the newest upstream nightly. A timer runs it every 15 minutes.
#
#   follow.sh            one round: is there a new nightly, or a new commit on `mine`? Then merge, build, test, publish, push
#   follow.sh status     where things stand; changes nothing
#
# Settings, from the environment:
#   FORK_DATA         folder for the git copy, scratch files and what the last rounds came to
#   FORK_OUT          folder where a finished build appears as <version>/. Same disk as FORK_DATA
#   FORK_URL          the fork, to read. FORK_PUSH_URL: to push to (FORK_URL without it; "off" = don't push)
#   FORK_CLAUDE       starts Claude for a merge conflict, such as "claude-token.sh run". Without it a conflict waits for you
#   FORK_METRICS      file to write numbers to for Prometheus. The alarms are made from those, one per problem
#
# The PC (personal/pc/pull.mjs) reports in FORK_OUT/pc-status.json, every 10 minutes: "ready" lists the versions it has. "lists" may add the
# sha256 of each one's t3-build.json; without it a build that was replaced under the same version looks picked up when it isn't.
#
# Exit 0: nothing to do, done, or a problem that is in the numbers and gets its own alarm. Anything else is a mistake in here.
#
# The same version can be published again, after a new commit on `mine`. The folder is then swapped in one step for the new one. The new
# one has another t3-build.json, and that file names every file with its hash, so a copy taken across the swap doesn't pass its check.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${FORK_DATA:?}" "${FORK_OUT:?}" "${FORK_URL:?}"
push_url=${FORK_PUSH_URL:-$FORK_URL}
upstream=${FORK_UPSTREAM:-https://github.com/pingdotgg/t3code.git}
releases=${FORK_RELEASES:-https://github.com/pingdotgg/t3code/releases/download}
pipeline=${FORK_PIPELINE:-$here/pipeline.sh}
frontend=${FORK_FRONTEND_TOOL:-$here/../pc/t3-frontend.mjs}
keep=3 claude_tries=2 need_mb=${FORK_NEED_MB:-8000} need_disk_gb=${FORK_NEED_DISK_GB:-20}
repo=$FORK_DATA/repo.git state=$FORK_DATA/state work=$FORK_DATA/work
export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME="fork builder" GIT_AUTHOR_EMAIL=fork-builder@localhost
export GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL

say() { echo "follow: $*"; }
g() { git -C "$repo" "$@"; }
# What is kept between rounds, one line per file:
#   ready     version, commit of `mine` it was made from, commit that was built, when
#   behind    since when something newer than `ready` has been waiting
#   failed    tag, commit of `mine`, how many times, when to try again, at which step
#   conflict  tag, tries by Claude, then the files. There only while a conflict is unresolved
#   tries     tag, how many times Claude has tried
#   pc        version, hash of its list, how many minutes the PC has been online without it, when last looked
recall() { cat "$state/$1" 2>/dev/null || true; }
note() { local f=$state/$1; shift; echo "$*" > "$f.new"; mv "$f.new" "$f"; }
forget() { local name; for name in "$@"; do rm -f -- "${state:?}/${name:?}"; done; }

# shellcheck disable=SC2329  # the trap in main calls it
numbers() {
  [ -n "${FORK_METRICS:-}" ] || return 0
  local since _ minutes
  read -r since < <(recall behind; echo 0) || true
  read -r _ _ minutes _ < <(recall pc; echo) || true
  { echo "homelab_t3_fork_behind_since_timestamp_seconds ${since:-0}"
    echo "homelab_t3_fork_conflict $([ -e "$state/conflict" ] && echo 1 || echo 0)"
    echo "homelab_t3_fork_pc_waiting_minutes ${minutes:-0}"
    echo "homelab_t3_fork_last_look_timestamp_seconds $(recall looked | grep . || echo 0)"
  } > "$FORK_METRICS.$$"
  chmod 644 "$FORK_METRICS.$$"; mv "$FORK_METRICS.$$" "$FORK_METRICS"
}

# Counts only time when the PC was heard from, so a PC that is switched off is not a problem.
look_at_pc() {
  local report=$FORK_OUT/pc-status.json version list has old_version old_list minutes last now
  read -r version _ < <(recall ready) || return 0
  [ -f "$FORK_OUT/$version/t3-build.json" ] || return 0
  list=$(sha256sum < "$FORK_OUT/$version/t3-build.json"); list=${list%% *}; now=$(date +%s)
  read -r old_version old_list minutes last < <(recall pc; echo) || true
  [ "$old_version $old_list" = "$version $list" ] || { minutes=0 last=$now; }
  has=$(node -e '
    const [, file, version, list] = process.argv;
    try {
      const { ready, lists } = JSON.parse(require("fs").readFileSync(file, "utf8"));
      if (ready.includes(version) && (lists?.[version] ?? list) === list) process.stdout.write("yes");
    } catch {}' "$report" "$version" "$list")
  if [ "$has" = yes ]; then minutes=0
  elif [ -n "$(find "$report" -mmin -30 2>/dev/null)" ]; then
    local passed=$(( (now - last) / 60 ))
    minutes=$(( minutes + (passed > 30 ? 30 : passed) ))
  fi
  note pc "$version $list $minutes $now"
}

newest_nightly() { # upstream numbers its nightlies upwards, also across versions
  timeout 120 git ls-remote --refs --tags "$upstream" 'refs/tags/v*-nightly.*' |
    sed -nE 's|^[0-9a-f]+\trefs/tags/(v[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+)$|\1|p' | sort -t. -k4,4n -k5,5n | tail -1
}

push() { # push COMMIT: an ordinary push, so work that arrived on `mine` meanwhile is never overwritten
  [ "$push_url" != off ] || { say "not pushing: switched off"; return 0; }
  if timeout 600 git -C "$repo" push -q "$push_url" "$1:refs/heads/mine"; then say "pushed ${1:0:10} to mine"
  else say "could not push; next round tries again"; fi
}

failed() { # failed STEP: waits 15 minutes, then 1, 4 and 12 hours
  local t s count=0 waits=(900 3600 14400 43200)
  read -r t s count _ < <(recall failed; echo) || true
  [ "$t $s" = "$tag $mine" ] || count=0
  local wait=${waits[$((count < 3 ? count : 3))]}
  note failed "$tag $mine $((count + 1)) $(($(date +%s) + wait)) $1"
  say "FAILED at $1 (time $((count + 1)) for this nightly and commit); tries again in $((wait / 60)) minutes"
}

merge() { # sets $merged, or returns 1
  merged=$mine
  ! g merge-base --is-ancestor "$tag" "$mine" || return 0
  local rc=0 tree files tried_tag tries
  g -c merge.conflictStyle=zdiff3 merge-tree --write-tree --no-messages -z "$mine" "$tag" > "$work/merge" || rc=$?
  [ "$rc" -le 1 ] || { failed merge; return 1; }
  IFS= read -r -d '' tree < "$work/merge"
  if [ "$rc" = 1 ]; then
    files=$(tail -z -n +2 "$work/merge" | cut -z -f2- | sort -zu | tr '\0' ' ')
    say "conflict in: $files"
    read -r tried_tag tries < <(recall tries; echo) || true
    [ "$tried_tag" = "$tag" ] || tries=0
    if [ -z "${FORK_CLAUDE:-}" ] || [ "$tries" -ge "$claude_tries" ]; then
      note conflict "$tag $tries $files"; failed conflict; return 1
    fi
    note tries "$tag $((tries + 1))"      # before the try, so one that is cut off counts too
    tree=$("$here/resolve.sh" "$repo" "$mine" "$tag" "$work/merge" "$work/claude") || {
      [ $((tries + 1)) -lt "$claude_tries" ] || note conflict "$tag $((tries + 1)) $files"
      failed conflict; return 1; }
    say "Claude resolved the conflict; the tests decide"
    resolved=1
  else forget conflict
  fi
  merged=$(g commit-tree "$tree" -p "$mine" -p "$tag^{commit}" -m "Merge $tag")
  # These files run on this machine, outside the container. They come from `mine` only, never from upstream or Claude.
  g diff --quiet "$mine" "$merged" -- personal || { say "the merge changes personal/"; failed personal; return 1; }
}

publish() {
  local version=$1 new=$FORK_OUT/.new old
  rm -rf -- "${FORK_OUT:?}/.new"; mv "$work/dist" "$new"
  if [ -e "$FORK_OUT/$version" ]; then mv --exchange -T "$new" "$FORK_OUT/$version"; rm -rf -- "${FORK_OUT:?}/.new"
  else mv -T "$new" "$FORK_OUT/$version"; fi
  while IFS= read -r old; do rm -rf -- "${FORK_OUT:?}/${old:?}"; done < <(
    find "$FORK_OUT" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-nightly.*' -printf '%f\n' | sort -t. -k4,4n -k5,5n | head -n "-$keep")
}

round() {
  local version r_version r_source r_merged f_tag f_mine f_next free resolved=""
  if ! tag=$(newest_nightly) || [ -z "$tag" ] ||
    ! timeout 1800 git -C "$repo" fetch -q --no-tags "$FORK_URL" +refs/heads/mine:refs/heads/mine; then
    say "GitHub can't be reached; next round tries again"; return 0
  fi
  mine=$(g rev-parse refs/heads/mine) version=${tag#v}
  note looked "$(date +%s)"
  read -r r_version r_source r_merged _ < <(recall ready; echo) || true
  if [ "$r_version" = "$version" ] && [ -d "$FORK_OUT/$version" ]; then
    if [ "$mine" = "$r_merged" ]; then forget behind failed conflict; say "up to date: $version"; return 0; fi
    if [ "$mine" = "$r_source" ]; then forget behind failed conflict; push "$r_merged"; return 0; fi
  fi
  # A tag comes some minutes before its release. Without the official server there is nothing to test on, and no app offers it yet.
  curl -fsSIL -m 60 -o /dev/null "$releases/$tag/t3-$version-linux-x64.tar.gz" || { say "$tag has no finished release yet"; return 0; }
  [ -e "$state/behind" ] || note behind "$(date +%s)"
  read -r f_tag f_mine _ f_next _ < <(recall failed; echo) || true
  if [ "$f_tag $f_mine" = "$tag $mine" ] && [ "$(date +%s)" -lt "$f_next" ]; then
    say "$tag failed before; tries again after $(date -d "@$f_next" '+%F %R')"; return 0; fi
  free=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
  [ "$free" -ge "$need_mb" ] || { say "only $free MB memory free; waiting"; return 0; }
  free=$(df --output=avail -BG "$FORK_DATA" | tail -1 | tr -dc 0-9)
  [ "$free" -ge "$need_disk_gb" ] || { say "only $free GB disk free; waiting"; return 0; }

  say "$tag with mine at ${mine:0:10}"
  timeout 1800 git -C "$repo" fetch -q --no-tags "$upstream" "+refs/tags/$tag:refs/tags/$tag" || { say "GitHub can't be reached; next round tries again"; return 0; }
  merge || return 0
  if ! "$pipeline" "$repo" "$merged" "$tag" "$work" 9>&-; then     # 9: a child that outlives this round must not hold the lock
    [ -z "$resolved" ] || [ "$(recall tries)" != "$tag $claude_tries" ] || note conflict "$tag $claude_tries (Claude's answer did not pass: $(recall ../work/step))"
    failed "$(cat "$work/step" 2>/dev/null || echo start)"; return 0
  fi
  node "$frontend" seal "$work/dist" "$version"
  publish "$version"
  note ready "$version $mine $merged $(date +%s)"
  forget behind failed conflict
  say "READY: $version from ${merged:0:10}"
  push "$merged"
}

status() {
  local f; for f in ready behind failed conflict tries pc looked; do printf '%-9s %s\n' "$f" "$(recall "$f" | sed 's/^$/-/')"; done
  ls -1 "$FORK_OUT" 2>/dev/null || true
}

scratch() { rm -rf -- "${FORK_DATA:?}/work"; }

# shellcheck disable=SC2329
leave() { "$pipeline" clean || true; scratch; numbers; }

main() {
  case ${1:-round} in round) ;; status) status; return ;; *) sed -n '2,5p' "$0"; return 2 ;; esac
  mkdir -p "$state" "$FORK_OUT"
  exec 9> "$FORK_DATA/lock"
  flock -n 9 || { say "another round is still going"; return 0; }
  trap leave EXIT
  trap 'exit 143' TERM INT
  scratch; mkdir -p "$work"
  "$pipeline" clean                       # what a round that was killed left behind
  git init -q --bare "$repo"              # changes nothing when it is there
  round
  look_at_pc
}
main "$@"; exit
