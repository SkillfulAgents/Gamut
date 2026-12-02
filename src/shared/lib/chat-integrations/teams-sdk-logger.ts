import type { App } from '@microsoft/teams.apps/dist/index.js'

// The SDK may log whole HTTP errors, including request headers. Gamut surfaces its own sanitized status.
const discard = () => {}
export const teamsSdkLogger: App['log'] = {
  debug: discard, info: discard, warn: discard, error: discard, trace: discard, log: discard,
  child() { return this },
}
