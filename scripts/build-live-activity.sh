#!/bin/bash
# Builds the menu bar Live Activity (macOS 27.3+). See docs/live-activity.md.
#   - libLiveActivityBridge.dylib: the main process loads it through koffi to
#     start, update and end the activity (native/macos/live-activity/
#     LiveActivityBridge.swift). Shipped as an extra resource.
#   - GamutLiveActivity.appex: the widget extension that draws it
#     (native/macos/live-activity/extension/, with the native orb in orb/).
#     Shipped in Contents/PlugIns,
#     which electron-builder never signs, so it is signed here, with its own
#     (sandbox) entitlements.
#
# Usage: ./scripts/build-live-activity.sh [--host-bundle-id ID] [--sign IDENTITY]
#   --host-bundle-id  the app that embeds the extension (default
#                     com.superagent.app); the extension's id is <ID>.live-activity
#   --sign            a codesign identity (default "-", ad-hoc). A real one also
#                     gets the hardened runtime and a timestamp, for notarization.
#
# Needs: an Xcode with the macOS 27.3 SDK, from LIVE_ACTIVITY_DEVELOPER_DIR or
# else the selected one (DEVELOPER_DIR / xcode-select). Without it this skips,
# and the app ships without the Live Activity. A no-op off macOS.
#
# Output (build/live-activity/):
#   libLiveActivityBridge.dylib   (arm64 + x86_64, loads on macOS 13+)
#   GamutLiveActivity.appex       (arm64 + x86_64, macOS 27.3+)

set -euo pipefail

if [ "$(uname)" != "Darwin" ]; then
  echo "Skipping the Live Activity: macOS only."
  exit 0
fi

HOST_BUNDLE_ID="com.superagent.app"
SIGN_IDENTITY="-"
while [ $# -gt 0 ]; do
  case "$1" in
    --host-bundle-id) HOST_BUNDLE_ID="$2"; shift 2 ;;
    --sign) SIGN_IDENTITY="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [ -n "${LIVE_ACTIVITY_DEVELOPER_DIR:-}" ]; then
  export DEVELOPER_DIR="$LIVE_ACTIVITY_DEVELOPER_DIR"
fi
SRC="native/macos/live-activity"
OUT="build/live-activity"
APPEX="$OUT/GamutLiveActivity.appex"
# Packaging takes whatever is here, so an earlier build (another Xcode's, or one
# made for the dev app) never outlives a run that skips or fails.
rm -rf "$OUT"

SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version)"
if [ "$(printf '%s\n27.3\n' "$SDK_VERSION" | sort -V | head -1)" != "27.3" ]; then
  echo "Skipping the Live Activity: it needs the macOS 27.3 SDK, and this Xcode has $SDK_VERSION."
  echo "Point LIVE_ACTIVITY_DEVELOPER_DIR at an Xcode 27.3 (…/Xcode.app/Contents/Developer) to build it."
  exit 0
fi

# The extension's version follows the app's, as plain integers.
VERSION="$(node -p "require('./package.json').version.split(/[-+]/)[0]")"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
mkdir -p "$OUT"

# --- The bridge: loads on the app's minimum macOS, ActivityKit weakly linked,
# and answers "unavailable" itself before 27.3.
for ARCH in arm64 x86_64; do
  xcrun swiftc -O -emit-library -module-name LiveActivityBridge \
    -target "$ARCH-apple-macos13.0" \
    -Xlinker -weak_framework -Xlinker ActivityKit \
    -Xlinker -install_name -Xlinker "@rpath/libLiveActivityBridge.dylib" \
    "$SRC/AgentsActivity.swift" "$SRC/LiveActivityBridge.swift" \
    -o "$WORK_DIR/bridge-$ARCH.dylib"
done
lipo -create "$WORK_DIR/bridge-arm64.dylib" "$WORK_DIR/bridge-x86_64.dylib" -output "$OUT/libLiveActivityBridge.dylib"
echo "Built $OUT/libLiveActivityBridge.dylib"

# --- The widget extension. The same flags Xcode gives an app extension target:
# compiled as one, entered through NSExtensionMain.
for ARCH in arm64 x86_64; do
  xcrun swiftc -O -parse-as-library -application-extension -module-name GamutLiveActivity \
    -target "$ARCH-apple-macos27.3" \
    -Xlinker -e -Xlinker _NSExtensionMain \
    "$SRC/AgentsActivity.swift" "$SRC/extension/GamutLiveActivity.swift" "$SRC"/orb/*.swift \
    -o "$WORK_DIR/appex-$ARCH"
done

mkdir -p "$APPEX/Contents/MacOS" "$APPEX/Contents/Resources"
lipo -create "$WORK_DIR/appex-arm64" "$WORK_DIR/appex-x86_64" -output "$APPEX/Contents/MacOS/GamutLiveActivity"
# The panel's hopping dots' fonts (scripts/build-live-activity-fonts.py).
cp "$SRC"/extension/GamutDot*.ttf "$APPEX/Contents/Resources/"

PLIST="$APPEX/Contents/Info.plist"
plutil -create xml1 "$PLIST"
plutil -insert CFBundleIdentifier -string "$HOST_BUNDLE_ID.live-activity" "$PLIST"
plutil -insert CFBundleExecutable -string GamutLiveActivity "$PLIST"
plutil -insert CFBundleName -string GamutLiveActivity "$PLIST"
plutil -insert CFBundleDisplayName -string Gamut "$PLIST"
plutil -insert CFBundlePackageType -string 'XPC!' "$PLIST"
plutil -insert CFBundleInfoDictionaryVersion -string 6.0 "$PLIST"
plutil -insert CFBundleDevelopmentRegion -string en "$PLIST"
plutil -insert CFBundleShortVersionString -string "$VERSION" "$PLIST"
plutil -insert CFBundleVersion -string "$VERSION" "$PLIST"
plutil -insert CFBundleSupportedPlatforms -json '["MacOSX"]' "$PLIST"
plutil -insert LSMinimumSystemVersion -string 27.3 "$PLIST"
plutil -insert NSSupportsLiveActivities -bool YES "$PLIST"
# Fonts in Contents/Resources.
plutil -insert ATSApplicationFontsPath -string . "$PLIST"
plutil -insert NSExtension -json '{"NSExtensionPointIdentifier":"com.apple.widgetkit-extension"}' "$PLIST"

if [ "$SIGN_IDENTITY" = "-" ]; then
  codesign --force --sign - --timestamp=none \
    --entitlements "$SRC/extension/GamutLiveActivity.entitlements" "$APPEX"
else
  codesign --force --sign "$SIGN_IDENTITY" --options runtime --timestamp \
    --entitlements "$SRC/extension/GamutLiveActivity.entitlements" "$APPEX"
fi
echo "Built $APPEX ($HOST_BUNDLE_ID.live-activity, signed by $SIGN_IDENTITY)"
