/**
 * The settings a new org starts from. Which providers, sign-in rules and sharing an org gets is its
 * deployment's decision, so they come from the deployment as JSON (the SEED_SETTINGS variable), as
 * a server deployment seeds a settings file. Set here is only what this runtime cannot work
 * without: its container runner, and the Worker's own origin as trusted for sign-in.
 */
import type { AppSettings } from '@shared/lib/config/settings'

/**
 * Not something this runtime cannot work without, but a default it wants: here a session read is
 * two round trips to D1 on every authenticated request, so a browser's session is read from its
 * signed cookie for this long instead (auth.sessionCookieCacheSeconds). The price is that a
 * revoked or banned session keeps working, and a changed app role keeps applying, for up to this
 * long in a browser that already holds the cookie, so it is kept at a minute. An org that has a
 * value, 0 (off) included, keeps it.
 */
export const SESSION_COOKIE_CACHE_SECONDS = 60
const CONTAINER_RUNNER = 'cloudflare-container'

/**
 * Changes `settings` in place; true when anything changed. `origin` is where browsers reach the
 * deploy. `named`: the deployment names that origin (APP_ORIGIN), so it is also the app's base
 * URL, which is the first trusted origin (appBaseUrlFrom). An origin a request came on is only
 * added after the ones already trusted.
 */
export function seedSettings(settings: AppSettings, seedJson: string | undefined, origin: string | undefined, named = false): boolean {
  let changed = false
  // Once: an org that finished setup keeps its settings, and the caller passes no seed once a
  // deploy has applied it (TaskManagerDurableObject.prepareOrg).
  if (seedJson?.trim() && !settings.app?.setupCompleted) {
    merge(settings as unknown as Record<string, unknown>, parseSeed(seedJson))
    changed = true
  }
  if (settings.container?.containerRunner !== CONTAINER_RUNNER) {
    settings.container = { ...settings.container, containerRunner: CONTAINER_RUNNER }
    changed = true
  }
  const trusted = settings.auth?.trustedOrigins ?? []
  // First when named: a deployment that moves the org to a new address names the new one, and
  // sign-in has to send that one as its redirect, not the address the org had before.
  if (origin && named && trusted[0] !== origin) {
    settings.auth = { ...settings.auth, trustedOrigins: [origin, ...trusted.filter((other) => other !== origin)] }
    changed = true
  } else if (origin && !trusted.includes(origin)) {
    settings.auth = { ...settings.auth, trustedOrigins: [...trusted, origin] }
    changed = true
  }
  if (settings.auth?.sessionCookieCacheSeconds === undefined) {
    settings.auth = { ...settings.auth, sessionCookieCacheSeconds: SESSION_COOKIE_CACHE_SECONDS }
    changed = true
  }
  return changed
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function parseSeed(json: string): Record<string, unknown> {
  let seed: unknown
  try {
    seed = JSON.parse(json)
  } catch (error) {
    throw new Error('SEED_SETTINGS is not valid JSON', { cause: error })
  }
  if (!isRecord(seed)) throw new Error('SEED_SETTINGS must be a JSON object')
  return seed
}

/** A section the seed names is merged key by key; anything else is set as the seed gives it. */
function merge(settings: Record<string, unknown>, seed: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(seed)) {
    const current = settings[key]
    settings[key] = isRecord(value) && isRecord(current) ? { ...current, ...value } : value
  }
}
