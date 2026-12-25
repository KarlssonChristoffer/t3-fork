#!/usr/bin/env bash
# Runs Claude Code with the current folder as the only one it can see: no home folder, no other files, and only its own sign-in.
set -euo pipefail
claude=$(readlink -f "$(command -v claude || echo "$HOME/.local/bin/claude")")
folder=$(pwd)
for name in $(compgen -e); do
  case $name in CLAUDE_CODE_OAUTH_TOKEN | LANG | TERM) ;; *) unset "$name" 2> /dev/null || true ;; esac
done
export PATH=/usr/bin HOME=/home/box DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
exec bwrap --unshare-all --share-net --die-with-parent --new-session \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/ssl /etc/ssl --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind-try /etc/hosts /etc/hosts \
  --proc /proc --dev /dev --tmpfs /tmp --dir /home/box --bind "$folder" /box --chdir /box --ro-bind "$claude" /claude /claude "$@"
