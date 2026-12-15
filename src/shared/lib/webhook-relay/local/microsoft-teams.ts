/**
 * Microsoft Teams (Bot Framework) request verification for endpoints this host
 * receives itself. A port of the platform proxy's check
 * (apps/proxy/src/webhooks/microsoft-teams.ts), with the same answers.
 *
 * Every Teams activity carries a Bot Connector JWT. It must be RS256, issued by
 * the Bot Framework, for this bot's app id, and name the activity's service URL;
 * its signing key must be endorsed for the `msteams` channel; and the activity
 * must be addressed to this bot in this tenant. An invoke gets its answer on
 * this same HTTP request, so the result says what to answer Microsoft with.
 */

import { trimTrailing } from './trim-trailing'
import {
  createRemoteJWKSet,
  customFetch,
  errors,
  jwksCache,
  jwtVerify,
  type ExportedJWKSCache,
  type JWKSCacheInput,
  type JWTVerifyGetKey,
} from 'jose'

export const TEAMS_ALGORITHM = 'microsoft-teams'
const ISSUER = 'https://api.botframework.com'
const METADATA_URL = new URL('https://login.botframework.com/v1/.well-known/openidconfiguration')
const GUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

export interface TeamsProfile {
  algorithm: typeof TEAMS_ALGORITHM
  app_id: string
  tenant_id: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function usesTeamsVerification(profile: unknown): profile is Record<string, unknown> {
  return isRecord(profile) && profile.algorithm === TEAMS_ALGORITHM
}

export function validateTeamsProfile(profile: Record<string, unknown>): { ok: true; profile: TeamsProfile } | { ok: false; error: string } {
  for (const field of ['app_id', 'tenant_id'] as const) {
    const value = profile[field]
    if (typeof value !== 'string' || !GUID.test(value)) {
      return { ok: false, error: `Microsoft Teams ${field} must be a GUID` }
    }
  }
  if (Object.keys(profile).some((key) => !['algorithm', 'app_id', 'tenant_id'].includes(key))) {
    return { ok: false, error: 'Unexpected field in Microsoft Teams verification profile' }
  }
  return {
    ok: true,
    profile: {
      algorithm: TEAMS_ALGORITHM,
      app_id: (profile.app_id as string).toLowerCase(),
      tenant_id: (profile.tenant_id as string).toLowerCase(),
    },
  }
}

/** Where Bot Connector tokens are checked against: the key set, and what each key is endorsed for. */
export interface TeamsSigningKeys {
  getKey: JWTVerifyGetKey
  /** The `endorsements` of the keys with this id in the key set last downloaded. */
  endorsementsOf(kid: string): unknown[]
}

/**
 * Microsoft's public Bot Connector keys, followed through its metadata on each
 * key-set refresh. jose caches them and bounds refreshes for unknown key ids.
 * One per relay: it holds the downloaded key set.
 */
export function botFrameworkSigningKeys(): TeamsSigningKeys {
  const cached: JWKSCacheInput = {}
  const getKey = createRemoteJWKSet(METADATA_URL, {
    [jwksCache]: cached,
    timeoutDuration: 2500,
    [customFetch]: async (url, options) => {
      const response = await fetch(url, options)
      if (!response.ok) throw new Error('Bot Connector discovery unavailable')
      const metadata: unknown = await response.json()
      if (!isRecord(metadata) || metadata.issuer !== ISSUER || typeof metadata.jwks_uri !== 'string' ||
          !Array.isArray(metadata.id_token_signing_alg_values_supported) ||
          !metadata.id_token_signing_alg_values_supported.includes('RS256')) {
        throw new Error('Invalid Bot Connector discovery document')
      }
      let keysUrl: URL
      try {
        keysUrl = new URL(metadata.jwks_uri)
      } catch {
        throw new Error('Invalid Bot Connector signing keys URL')
      }
      if (keysUrl.origin !== METADATA_URL.origin || keysUrl.username || keysUrl.password) {
        throw new Error('Invalid Bot Connector signing keys URL')
      }
      return fetch(keysUrl, options)
    },
  })
  return {
    getKey,
    endorsementsOf: (kid) => ((cached as Partial<ExportedJWKSCache>).jwks?.keys ?? []).filter((key) => key.kid === kid)
      .map((key) => (key as { endorsements?: unknown }).endorsements),
  }
}

function serviceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      !(url.hostname === 'smba.trafficmanager.net' || url.hostname.endsWith('.msg.teams.microsoft.com') ||
        url.hostname === 'smba.infra.gcc.teams.microsoft.com')) return null
  return trimTrailing(url.href, '/')
}

function activityMatches(activity: Record<string, unknown>, profile: TeamsProfile): boolean {
  if (activity.channelId !== 'msteams' || !isRecord(activity.recipient) || !isRecord(activity.conversation) ||
      typeof activity.recipient.id !== 'string' ||
      activity.recipient.id.replace(/^28:/, '').toLowerCase() !== profile.app_id) return false
  const channelTenant = isRecord(activity.channelData) && isRecord(activity.channelData.tenant)
    ? activity.channelData.tenant.id : undefined
  const tenants = [channelTenant, activity.conversation.tenantId].filter((value) => value !== undefined)
  return tenants.length > 0 && tenants.every((tenant) => typeof tenant === 'string' && tenant.toLowerCase() === profile.tenant_id)
}

/** What to answer Microsoft with once the activity is kept for the workspace. */
export interface TeamsAcknowledgement {
  status: number
  body: unknown
}

export type TeamsResult =
  | { ok: true; acknowledgement: TeamsAcknowledgement }
  | { ok: false; status: 400 | 401 | 403 | 405 | 501 | 503; reason: string }

export async function verifyTeamsActivity(
  storedProfile: Record<string, unknown>,
  method: string,
  authorization: string | null,
  body: string,
  nowSecs: number,
  keys: TeamsSigningKeys,
): Promise<TeamsResult> {
  const validated = validateTeamsProfile(storedProfile)
  if (!validated.ok) return { ok: false, status: 503, reason: 'Invalid stored Teams profile' }
  const profile = validated.profile
  if (method !== 'POST') return { ok: false, status: 405, reason: 'Teams activities require POST' }
  const token = /^Bearer ([^\s]+)$/i.exec(authorization ?? '')?.[1]
  if (!token) return { ok: false, status: 401, reason: 'Missing Teams token' }
  let activity: unknown
  try { activity = JSON.parse(body) } catch { /* not JSON */ }
  if (!isRecord(activity) || typeof activity.type !== 'string' || !activity.type) {
    return { ok: false, status: 400, reason: 'Invalid Teams activity' }
  }
  const service = serviceUrl(activity.serviceUrl)
  if (!service || !activityMatches(activity, profile)) {
    return { ok: false, status: 401, reason: 'Invalid Teams activity identity' }
  }
  try {
    const { protectedHeader, payload } = await jwtVerify(token, keys.getKey, {
      algorithms: ['RS256'], issuer: ISSUER, audience: profile.app_id, requiredClaims: ['exp', 'serviceurl'],
      currentDate: new Date(nowSecs * 1000), clockTolerance: 300,
    })
    if (payload.aud !== profile.app_id || serviceUrl(payload.serviceurl) !== service) {
      return { ok: false, status: 401, reason: 'Invalid Teams token claims' }
    }
    // Microsoft issues keys for several channels. Only the signing key of this
    // token can grant its msteams endorsement.
    const endorsements = protectedHeader.kid ? keys.endorsementsOf(protectedHeader.kid) : []
    if (endorsements.length !== 1 || !Array.isArray(endorsements[0]) || !endorsements[0].includes('msteams')) {
      return { ok: false, status: 403, reason: 'Signing key lacks Teams endorsement' }
    }
  } catch (error) {
    if (error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid ||
        error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired ||
        error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JWSSignatureVerificationFailed ||
        error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys ||
        error instanceof errors.JOSENotSupported) {
      return { ok: false, status: 401, reason: 'Invalid Teams token' }
    }
    return { ok: false, status: 503, reason: 'Teams signing keys unavailable' }
  }

  // An invoke's result travels on this HTTP request. The receipt goes only
  // once the activity is kept for the workspace.
  if (activity.type === 'invoke') {
    if (activity.name === 'adaptiveCard/action') {
      return { ok: true, acknowledgement: { status: 200, body: {
        statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: 'Gamut received your response for processing.',
      } } }
    }
    if (activity.name !== 'fileConsent/invoke') {
      return { ok: false, status: 501, reason: 'Unsupported Teams invoke' }
    }
  }
  return { ok: true, acknowledgement: { status: 200, body: null } }
}
