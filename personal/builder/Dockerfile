# Builder and smoke-test image for the T3 Code fork's web frontend.
# Holds only tools: Node (base image, by digest), pnpm, Playwright with headless Chromium.
# Vite+ is NOT installed here: it comes from upstream's own lockfile (SHA-512 per package) at install time.
# image.sh reads the versions from a nightly tag and passes them in.
ARG BASE
FROM ${BASE}
ARG PNPM_VERSION
ARG PNPM_INTEGRITY
ARG PLAYWRIGHT_VERSION
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
RUN set -eu; \
    mkdir -p /opt/tools; cd /opt/tools; \
    printf '{"private":true,"dependencies":{"pnpm":"%s","playwright":"%s"}}\n' "$PNPM_VERSION" "$PLAYWRIGHT_VERSION" > package.json; \
    npm install --no-fund --no-audit; \
    got=$(node -p 'require("./package-lock.json").packages["node_modules/pnpm"].integrity'); \
    [ "$got" = "$PNPM_INTEGRITY" ] || { echo "pnpm integrity is $got, expected $PNPM_INTEGRITY" >&2; exit 1; }; \
    npm audit signatures; \
    ln -s /opt/tools/node_modules/.bin/pnpm /usr/local/bin/pnpm; \
    node node_modules/playwright/cli.js install --with-deps --only-shell chromium; \
    rm -rf /var/lib/apt/lists/* /root/.npm; \
    mkdir -p /work; chown node:node /work
COPY --chmod=0755 inside/ /opt/fork/
USER node
ENV HOME=/work/home CI=true pnpm_config_store_dir=/work/store pnpm_config_cache_dir=/work/pnpm-cache
WORKDIR /work
