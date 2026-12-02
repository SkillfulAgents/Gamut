#!/usr/bin/env bash
#
# The real-Chromium unit suites (src/*.chromium.test.ts), run inside the agent
# container image against the Chromium it ships. `npm test` runs them on
# whatever Chrome the machine has (on CI, the runner's own) and skips them
# where there is none; agents use the image's headless shell, which differs.
# Requires: Docker
# Usage: ./test-chromium-suites.sh [image]
#
set -euo pipefail

IMAGE="${1:-superagent-container}"
SRC="$(cd "$(dirname "$0")" && pwd)"

# On a copy of the source, leaving out the checkout's node_modules (built for
# another platform, perhaps); the image holds production dependencies only,
# and the suites need vitest.
docker run --rm --init \
  -v "$SRC:/src:ro" \
  -e NODE_ENV=development \
  -e LOGIN_TEST_CHROMIUM=/opt/playwright-browsers/chromium-current \
  --entrypoint bash \
  "$IMAGE" -c '
    set -euo pipefail
    # Without it the suites skip, and pass.
    test -x "$LOGIN_TEST_CHROMIUM"
    mkdir -p /tmp/agent-container
    tar -C /src --exclude=./node_modules --exclude=./dist -cf - . | tar -C /tmp/agent-container -xf -
    cd /tmp/agent-container
    npm ci --include=dev --no-audit --no-fund
    npx vitest run .chromium.test
  '
