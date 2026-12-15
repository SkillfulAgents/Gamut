/**
 * Webhook signature verification for endpoints this host receives itself.
 *
 * A port of the platform proxy's engine (apps/proxy/src/webhooks/verification.ts),
 * kept byte-for-byte compatible so a profile verifies the same deliveries on
 * either relay. A 5-knob HMAC profile (algorithm, encoding, signature header,
 * signed-string template, secret, plus optional prefix and timestamp knobs)
 * covers GitHub, Stripe, Slack, Shopify, Linear, Standard Webhooks/Svix and
 * most others. Pure and clock-injected (`nowSecs`).
 *
 * Outcomes:
 *   verified    a signature candidate matched
 *   failed      the profile is expressible but the request doesn't check out
 *               (ingest answers 401 and keeps nothing)
 *   unsupported the stored profile asks for something this engine doesn't
 *               speak (soft-fail: ingest keeps the event as verified:false)
 */

import { trimTrailing } from './trim-trailing'
import { usesTeamsVerification, validateTeamsProfile } from './microsoft-teams'

const SUPPORTED_ALGORITHMS = ['hmac-sha256', 'hmac-sha1'] as const
const SUPPORTED_ENCODINGS = ['hex', 'base64'] as const
const SUPPORTED_SECRET_ENCODINGS = ['utf8', 'base64'] as const
const TEMPLATE_VARS = ['body', 'timestamp', 'webhook_id', 'url', 'method'] as const
const DEFAULT_TOLERANCE_SECS = 300
const MAX_SIGNATURE_CANDIDATES = 16
// RFC 9110 field-name token. Headers.get() throws a TypeError on anything
// else, and verification must never throw on a stored profile.
const HTTP_FIELD_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export interface HmacProfile {
  algorithm: (typeof SUPPORTED_ALGORITHMS)[number]
  encoding: (typeof SUPPORTED_ENCODINGS)[number]
  /** Header carrying the signature (case-insensitive). */
  header: string
  /** Optional literal prefix to strip from each candidate, e.g. "sha256=". */
  prefix?: string
  /** Signed-string template, e.g. "{body}", "v0:{timestamp}:{body}". */
  template: string
  /** Header carrying the replay timestamp (enables the tolerance window). */
  timestamp_header?: string
  /** Header carrying the message id for {webhook_id} (default "webhook-id"). */
  webhook_id_header?: string
  tolerance_secs?: number
  secret: string
  /** "base64" covers Standard-Webhooks/Svix secrets (an optional "whsec_" prefix is stripped first). */
  secret_encoding?: (typeof SUPPORTED_SECRET_ENCODINGS)[number]
}

export interface VerificationInput {
  /** Raw request body: the HMAC is computed over these exact bytes. */
  bodyBytes: Uint8Array
  headers: Headers
  /** Public URL as the sender signed it. */
  url: string
  method: string
  nowSecs: number
}

export type VerificationResult =
  | { outcome: 'verified' }
  | { outcome: 'failed'; reason: string }
  | { outcome: 'unsupported'; reason: string }

export type ProfileValidation<T> = { ok: true; profile: T } | { ok: false; error: string }

/** Constant-time for equal lengths; digests of one profile are always the same length. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  const encoder = new TextEncoder()
  const aBuf = encoder.encode(a)
  const bBuf = encoder.encode(b)
  if (aBuf.length !== bBuf.length) return false
  let diff = 0
  for (let i = 0; i < aBuf.length; i++) diff |= aBuf[i] ^ bBuf[i]
  return diff === 0
}

/**
 * Validates an untrusted profile where an endpoint is created or changed.
 * Strict: a profile this engine can't honor is refused then, so "configured
 * but unverifiable" can only come from schemes added later.
 */
export function validateVerificationProfile(value: unknown): ProfileValidation<HmacProfile> | ReturnType<typeof validateTeamsProfile> {
  return usesTeamsVerification(value) ? validateTeamsProfile(value) : validateHmacProfile(value)
}

export function validateHmacProfile(value: unknown): ProfileValidation<HmacProfile> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'verification must be an object' }
  }
  const v = value as Record<string, unknown>

  if (!SUPPORTED_ALGORITHMS.includes(v.algorithm as never)) {
    return { ok: false, error: `algorithm must be one of: ${SUPPORTED_ALGORITHMS.join(', ')}` }
  }
  if (!SUPPORTED_ENCODINGS.includes(v.encoding as never)) {
    return { ok: false, error: `encoding must be one of: ${SUPPORTED_ENCODINGS.join(', ')}` }
  }
  if (typeof v.header !== 'string' || !v.header.trim()) {
    return { ok: false, error: 'header is required' }
  }
  if (!HTTP_FIELD_NAME.test(v.header.trim())) {
    return { ok: false, error: 'header must be a valid HTTP header name' }
  }
  if (typeof v.secret !== 'string' || !v.secret) {
    return { ok: false, error: 'secret is required' }
  }
  if (typeof v.template !== 'string' || !v.template.includes('{body}')) {
    return { ok: false, error: 'template is required and must include {body}' }
  }
  const unknownVars = [...v.template.matchAll(/\{([a-z_]+)\}/g)]
    .map((m) => m[1])
    .filter((name) => !TEMPLATE_VARS.includes(name as never))
  if (unknownVars.length > 0) {
    return {
      ok: false,
      error: `template uses unsupported variables: ${unknownVars.join(', ')} (supported: ${TEMPLATE_VARS.map((n) => `{${n}}`).join(' ')})`,
    }
  }
  for (const key of ['prefix', 'timestamp_header', 'webhook_id_header'] as const) {
    if (v[key] !== undefined && typeof v[key] !== 'string') {
      return { ok: false, error: `${key} must be a string` }
    }
  }
  for (const key of ['timestamp_header', 'webhook_id_header'] as const) {
    if (typeof v[key] === 'string' && !HTTP_FIELD_NAME.test((v[key] as string).trim())) {
      return { ok: false, error: `${key} must be a valid HTTP header name` }
    }
  }
  if (
    v.tolerance_secs !== undefined &&
    (typeof v.tolerance_secs !== 'number' || !Number.isFinite(v.tolerance_secs) || v.tolerance_secs <= 0)
  ) {
    return { ok: false, error: 'tolerance_secs must be a positive number' }
  }
  if (v.secret_encoding !== undefined && !SUPPORTED_SECRET_ENCODINGS.includes(v.secret_encoding as never)) {
    return { ok: false, error: `secret_encoding must be one of: ${SUPPORTED_SECRET_ENCODINGS.join(', ')}` }
  }
  if (v.secret_encoding === 'base64') {
    // Decoded with the same primitive delivery uses, so anything accepted here
    // can be turned into key bytes when a webhook arrives.
    const raw = (v.secret as string).replace(/^whsec_/, '')
    if (!/^[A-Za-z0-9+/]+=*$/.test(raw) || !decodesAsBase64(raw)) {
      return { ok: false, error: 'secret is not valid base64 for secret_encoding=base64' }
    }
  }
  // Unknown fields are dropped rather than refused, as on the platform.
  return {
    ok: true,
    profile: {
      algorithm: v.algorithm as HmacProfile['algorithm'],
      encoding: v.encoding as HmacProfile['encoding'],
      header: (v.header as string).trim(),
      template: v.template as string,
      secret: v.secret as string,
      ...(v.prefix !== undefined ? { prefix: v.prefix as string } : {}),
      ...(v.timestamp_header !== undefined ? { timestamp_header: (v.timestamp_header as string).trim() } : {}),
      ...(v.webhook_id_header !== undefined ? { webhook_id_header: (v.webhook_id_header as string).trim() } : {}),
      ...(v.tolerance_secs !== undefined ? { tolerance_secs: v.tolerance_secs as number } : {}),
      ...(v.secret_encoding !== undefined ? { secret_encoding: v.secret_encoding as HmacProfile['secret_encoding'] } : {}),
    },
  }
}

/**
 * Signature candidates in a header value, in the three shapes found in the wild:
 *  - Stripe: "t=1712000000,v1=<hex>,v1=<hex2>", every v* value plus the embedded timestamp
 *  - Standard Webhooks/Svix: "v1,<b64> v1,<b64>", space-separated, scheme-comma-prefixed
 *  - raw: the whole value, optionally "sha256="/"v0="-prefixed (the profile's `prefix`)
 */
export function parseSignatureHeader(raw: string, prefix?: string): { candidates: string[]; embeddedTimestamp?: string } {
  const trimmed = raw.trim()

  if (/(^|,)\s*t=\d+\s*(,|$)/.test(trimmed) && /(^|,)\s*v\d+=/.test(trimmed)) {
    const candidates: string[] = []
    let embeddedTimestamp: string | undefined
    for (const part of trimmed.split(',')) {
      const eq = part.indexOf('=')
      if (eq === -1) continue
      const key = part.slice(0, eq).trim()
      const value = part.slice(eq + 1).trim()
      if (key === 't') embeddedTimestamp = value
      else if (/^v\d+$/.test(key)) candidates.push(value)
    }
    return { candidates: candidates.slice(0, MAX_SIGNATURE_CANDIDATES), embeddedTimestamp }
  }

  const candidates = trimmed
    .split(/\s+/)
    .filter(Boolean)
    .map((item) => {
      // A duplicated header arrives joined as "sig1, sig2": drop the comma the
      // join leaves on each item (any-of semantics still apply).
      const cleaned = trimTrailing(item, ',')
      const svix = cleaned.match(/^v\d+,(.+)$/)
      let candidate = svix ? svix[1] : cleaned
      if (prefix && candidate.startsWith(prefix)) candidate = candidate.slice(prefix.length)
      return candidate
    })
    .filter(Boolean)
  return { candidates: candidates.slice(0, MAX_SIGNATURE_CANDIDATES) }
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** The signed message as bytes: template text UTF-8 encoded around the raw body bytes. */
function buildSignedMessage(
  template: string,
  vars: { bodyBytes: Uint8Array; timestamp?: string; webhookId?: string; url: string; method: string },
): { ok: true; message: Uint8Array } | { ok: false; missing: string } {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  let lastIndex = 0
  for (const match of template.matchAll(/\{(body|timestamp|webhook_id|url|method)\}/g)) {
    if (match.index > lastIndex) parts.push(encoder.encode(template.slice(lastIndex, match.index)))
    const name = match[1]
    if (name === 'body') parts.push(vars.bodyBytes)
    else if (name === 'timestamp') {
      if (vars.timestamp === undefined) return { ok: false, missing: 'timestamp' }
      parts.push(encoder.encode(vars.timestamp))
    } else if (name === 'webhook_id') {
      if (vars.webhookId === undefined) return { ok: false, missing: 'webhook_id' }
      parts.push(encoder.encode(vars.webhookId))
    } else if (name === 'url') parts.push(encoder.encode(vars.url))
    else if (name === 'method') parts.push(encoder.encode(vars.method))
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < template.length) parts.push(encoder.encode(template.slice(lastIndex)))
  return { ok: true, message: concatBytes(parts) }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function decodesAsBase64(raw: string): boolean {
  try {
    atob(raw)
    return true
  } catch {
    return false
  }
}

function secretToKeyBytes(profile: HmacProfile): Uint8Array | null {
  if (profile.secret_encoding === 'base64') {
    try {
      const raw = atob(profile.secret.replace(/^whsec_/, ''))
      const bytes = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
      return bytes
    } catch {
      return null
    }
  }
  return new TextEncoder().encode(profile.secret)
}

async function computeHmac(profile: HmacProfile, message: Uint8Array): Promise<string | null> {
  const keyBytes = secretToKeyBytes(profile)
  if (!keyBytes) return null
  const hash = profile.algorithm === 'hmac-sha1' ? 'SHA-1' : 'SHA-256'
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'HMAC', hash }, false, ['sign'])
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, message as BufferSource))
  return profile.encoding === 'hex' ? bytesToHex(signature) : bytesToBase64(signature)
}

/** Timestamps arrive as seconds or milliseconds. */
function timestampToSecs(raw: string): number | null {
  const value = Number(raw.trim())
  if (!Number.isFinite(value)) return null
  return value > 1e11 ? value / 1000 : value
}

export async function verifySignature(profileValue: unknown, input: VerificationInput): Promise<VerificationResult> {
  // A stored profile is validated again: soft-fail, never throw, never claim verified.
  const validated = validateHmacProfile(profileValue)
  if (!validated.ok) return { outcome: 'unsupported', reason: validated.error }
  const profile = validated.profile

  const headerValue = input.headers.get(profile.header)
  if (!headerValue) return { outcome: 'failed', reason: 'missing_signature_header' }

  const { candidates, embeddedTimestamp } = parseSignatureHeader(headerValue, profile.prefix)
  if (candidates.length === 0) return { outcome: 'failed', reason: 'malformed_signature_header' }

  // The replay timestamp: an explicit header first, then one embedded in a
  // structured signature header (Stripe's t=).
  let timestampRaw: string | undefined
  if (profile.timestamp_header) {
    timestampRaw = input.headers.get(profile.timestamp_header) ?? undefined
    if (timestampRaw === undefined) return { outcome: 'failed', reason: 'missing_timestamp_header' }
  } else if (embeddedTimestamp !== undefined) {
    timestampRaw = embeddedTimestamp
  }

  if (timestampRaw !== undefined) {
    const tsSecs = timestampToSecs(timestampRaw)
    if (tsSecs === null) return { outcome: 'failed', reason: 'malformed_timestamp' }
    const tolerance = profile.tolerance_secs ?? DEFAULT_TOLERANCE_SECS
    if (Math.abs(input.nowSecs - tsSecs) > tolerance) return { outcome: 'failed', reason: 'timestamp_out_of_tolerance' }
  }

  let webhookId: string | undefined
  if (profile.template.includes('{webhook_id}')) {
    webhookId = input.headers.get(profile.webhook_id_header ?? 'webhook-id') ?? undefined
    if (webhookId === undefined) return { outcome: 'failed', reason: 'missing_webhook_id_header' }
  }

  const built = buildSignedMessage(profile.template, {
    bodyBytes: input.bodyBytes,
    timestamp: timestampRaw,
    webhookId,
    url: input.url,
    method: input.method,
  })
  if (!built.ok) return { outcome: 'failed', reason: `missing_${built.missing}` }

  const expected = await computeHmac(profile, built.message)
  if (expected === null) return { outcome: 'unsupported', reason: 'undecodable_secret' }
  for (const candidate of candidates) {
    // Hex digests are case-insensitive in the wild.
    const normalized = profile.encoding === 'hex' ? candidate.toLowerCase() : candidate
    if (timingSafeEqual(normalized, expected)) return { outcome: 'verified' }
  }
  return { outcome: 'failed', reason: 'signature_mismatch' }
}
