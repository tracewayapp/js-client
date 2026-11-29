#!/bin/sh
# Starts Playwright's Chromium pinned to the app cores (03-MEASUREMENT.md §5.3: the app on cores 0-1, the gateway,
# backend and driver on 2-3). Every Chromium process (zygote, renderers, GPU, network) inherits the affinity.
exec taskset -c "${FM_APP_CPUS:-0,1}" "${FM_CHROME_BIN:-$HOME/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome}" "$@"
