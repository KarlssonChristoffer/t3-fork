# Test machine for the real desktop app: a virtual screen, a window manager and the libraries Electron needs.
# BASE is the frontend builder image, which already holds Node and Playwright.
ARG BASE
FROM ${BASE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb openbox xdotool imagemagick x11-utils file git ca-certificates dbus \
      libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 libnotify4 libsecret-1-0 \
 && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 bash-shim /usr/local/bin/bash
USER node
