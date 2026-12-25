#!/bin/sh
# Runs as root in the container that becomes the image: pnpm, and Playwright with headless Chromium. Vite+ is not in it: that comes
# from upstream's own lockfile (SHA-512 per package) at install time.
# No package's install script runs here, and nothing of a package runs before its signature is checked.
set -eu
mkdir -p /opt/tools /work; chown node:node /opt/tools /work; cd /opt/tools
as_node() { HOME=/tmp/npm setpriv --reuid=node --regid=node --clear-groups "$@"; }
printf '{"private":true,"dependencies":{"pnpm":"%s","playwright":"%s"}}\n' "$PNPM_VERSION" "$PLAYWRIGHT_VERSION" > package.json
as_node npm install --ignore-scripts --no-fund --no-audit
got=$(node -p 'require("./package-lock.json").packages["node_modules/pnpm"].integrity')
[ "$got" = "$PNPM_INTEGRITY" ] || { echo "pnpm integrity is $got, expected $PNPM_INTEGRITY" >&2; exit 1; }
as_node npm audit signatures
chown -R root:root /opt/tools
ln -s /opt/tools/node_modules/.bin/pnpm /usr/local/bin/pnpm
PLAYWRIGHT_BROWSERS_PATH=/opt/browsers node node_modules/playwright/cli.js install --with-deps --only-shell chromium
rm -rf /var/lib/apt/lists/* /tmp/npm
chmod 755 /opt/fork/*
