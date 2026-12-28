import fs from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { extensionSignArgs } = require('./sign-mac.cjs') as {
  extensionSignArgs: (options: { identity: string; keychain?: string }, extension: string) => string[]
}

const EXTENSION = '/out/Gamut.app/Contents/PlugIns/GamutLiveActivity.appex'

describe('signing the Live Activity extension', () => {
  it('signs as notarization wants, with the app’s identity and keychain, and the extension’s own sandbox', () => {
    const args = extensionSignArgs({ identity: 'ABC123', keychain: '/tmp/ci.keychain' }, EXTENSION)
    const entitlements = args[args.indexOf('--entitlements') + 1]
    expect(args).toEqual([
      '--sign', 'ABC123', '--force', '--keychain', '/tmp/ci.keychain', '--timestamp', '--options', 'runtime',
      '--entitlements', entitlements, EXTENSION,
    ])
    expect(fs.readFileSync(entitlements, 'utf8')).toContain('com.apple.security.app-sandbox')
  })

  it('uses the default keychains when electron-builder made none', () => {
    expect(extensionSignArgs({ identity: 'ABC123' }, EXTENSION)).not.toContain('--keychain')
  })
})
