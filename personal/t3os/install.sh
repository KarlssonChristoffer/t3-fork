#!/usr/bin/env bash
# Puts t3os-screen on a computer with T3OS, for this user only. No sudo. Run it again after a change.
#   ./install.sh            installs or updates, and starts it
#   ./install.sh status     is it running, and does it answer?
#   ./install.sh remove     takes everything away again
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
program=~/.local/share/t3os-screen
units=~/.config/systemd/user

# Without lingering, the service runs only while this user is signed in on the computer.
warn_about_linger() {
  [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] ||
    echo "Note: it stops when $(id -un) signs out. To let it start with the computer: sudo loginctl enable-linger $(id -un)"
}

answers() {
  python3 - <<'PY'
import socket
with socket.create_connection(("127.0.0.1", 47810), 3) as one:
    one.sendall(b'{"v":1,"probe":true}\n')
    raise SystemExit(b'"state": "idle"' not in one.recv(200))
PY
}

case ${1:-install} in
  install)
    for need in ffmpeg python3; do command -v "$need" >/dev/null || { echo "$need is missing, so nothing was installed" >&2; exit 1; }; done
    ffmpeg -hide_banner -devices 2>/dev/null | grep -q x11grab || { echo "This ffmpeg can't read a screen (x11grab), so nothing was installed" >&2; exit 1; }
    install -Dm644 "$here/t3os-screen.py" "$program/t3os-screen.py"
    install -Dm644 "$here/t3os-screen.service" "$units/t3os-screen.service"
    systemctl --user daemon-reload
    systemctl --user enable --quiet t3os-screen.service
    systemctl --user restart t3os-screen.service
    for _ in 1 2 3 4 5 6 7 8 9 10; do answers 2>/dev/null && { echo "t3os-screen runs and answers"; warn_about_linger; exit 0; }; sleep 0.5; done
    echo "t3os-screen doesn't answer: journalctl --user -u t3os-screen" >&2; exit 1 ;;
  status)
    systemctl --user --no-pager --lines 5 status t3os-screen.service || true
    warn_about_linger
    answers 2>/dev/null && echo "It answers" || { echo "It doesn't answer"; exit 1; } ;;
  remove)
    systemctl --user disable --now --quiet t3os-screen.service || true
    rm -f "$units/t3os-screen.service" "$program/t3os-screen.py"
    rmdir "$program" 2>/dev/null || true
    systemctl --user daemon-reload
    echo "t3os-screen is gone" ;;
  *) echo "install, status or remove" >&2; exit 2 ;;
esac
