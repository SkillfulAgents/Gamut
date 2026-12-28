// electron-builder `mac.sign`: signs the Live Activity's widget extension, then
// the app as electron-builder does by default.
//
// electron-builder skips Contents/PlugIns, and the extension arrives signed ad
// hoc by scripts/build-live-activity.sh, which notarization refuses. It can't be
// signed for release there: in CI the certificate is only in the keychain
// electron-builder makes, which this hook is handed. It goes first, because the
// app's own signature seals what is inside it.

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { sign: signApp } = require('app-builder-lib/out/codeSign/macCodeSign')

const ENTITLEMENTS = path.join(__dirname, '../../native/macos/live-activity/extension/GamutLiveActivity.entitlements')

/** `codesign`'s arguments for the extension, from the options electron-builder signs the app with. */
function extensionSignArgs(options, extension) {
  return [
    '--sign', options.identity,
    '--force',
    ...(options.keychain ? ['--keychain', options.keychain] : []),
    '--timestamp',
    '--options', 'runtime',
    '--entitlements', ENTITLEMENTS,
    extension,
  ]
}

async function sign(options) {
  const extension = path.join(options.app, 'Contents/PlugIns/GamutLiveActivity.appex')
  // Not there when the build machine's Xcode couldn't build it.
  if (fs.existsSync(extension)) {
    execFileSync('codesign', extensionSignArgs(options, extension), { stdio: 'inherit' })
  }
  await signApp(options)
}

module.exports = sign
module.exports.extensionSignArgs = extensionSignArgs
