#!/bin/bash
# Development only: lets `npm run dev:electron` show the menu bar Live Activity.
#
# macOS draws an activity with the widget extension of the app that started it,
# and in development that app is node_modules' Electron.app. So this builds the
# extension for it, puts it in Electron.app/Contents/PlugIns, gives this
# checkout's Electron.app its own bundle id, adds NSSupportsLiveActivities to its
# Info.plist and re-signs it ad hoc (it ships ad-hoc signed). An `npm install`
# that replaces Electron undoes it; run this again then (and restart the app).
# See docs/live-activity.md.
#
# Usage: ./scripts/dev-live-activity.sh   (with LIVE_ACTIVITY_DEVELOPER_DIR, as
# for build-live-activity.sh, when the selected Xcode isn't 27.3)

set -euo pipefail

ELECTRON_APP="node_modules/electron/dist/Electron.app"
if [ ! -d "$ELECTRON_APP" ]; then
  node node_modules/.bin/install-electron
fi
# Every checkout's Electron.app is com.github.Electron, and ActivityKit checks
# the Info.plist of whichever copy LaunchServices picks (a running one in
# another worktree, say), so a start fails with "Target does not include
# NSSupportsLiveActivities". This checkout's copy gets an id of its own.
HOST_BUNDLE_ID="com.github.Electron.dev-$(basename "$PWD" | tr -c 'A-Za-z0-9.\n-' '-')"
plutil -replace CFBundleIdentifier -string "$HOST_BUNDLE_ID" "$ELECTRON_APP/Contents/Info.plist"

./scripts/build-live-activity.sh --host-bundle-id "$HOST_BUNDLE_ID"
if [ ! -d build/live-activity/GamutLiveActivity.appex ]; then
  echo "No extension was built; nothing to install." >&2
  exit 1
fi

# The activity of an earlier run would otherwise keep the old extension's views.
pkill -x GamutLiveActivity 2>/dev/null || true

mkdir -p "$ELECTRON_APP/Contents/PlugIns"
rm -rf "$ELECTRON_APP/Contents/PlugIns/GamutLiveActivity.appex"
cp -R build/live-activity/GamutLiveActivity.appex "$ELECTRON_APP/Contents/PlugIns/"
plutil -replace NSSupportsLiveActivities -bool YES "$ELECTRON_APP/Contents/Info.plist"
# As the packaged app declares superagent://: the menu bar opens the panel's
# links only in an app that does (docs/live-activity.md).
plutil -replace CFBundleURLTypes -json '[{"CFBundleURLName":"Gamut","CFBundleURLSchemes":["superagent-dev"]}]' "$ELECTRON_APP/Contents/Info.plist"
codesign --force --sign - "$ELECTRON_APP"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$ELECTRON_APP"
# LaunchServices doesn't pick up the extensions of an app under node_modules on
# its own.
pluginkit -a "$ELECTRON_APP/Contents/PlugIns/GamutLiveActivity.appex"
echo "Installed the Live Activity extension into $ELECTRON_APP ($HOST_BUNDLE_ID.live-activity)"
