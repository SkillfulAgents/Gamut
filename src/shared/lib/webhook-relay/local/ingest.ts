/**
 * The local relay's public ingest: ANY <public URL>/hooks/{id}.
 *
 * The same pipeline as the platform proxy's /v1/hooks/{token}
 * (apps/proxy/src/webhooks/hooks.ts), so a sender sees the same answers and a
 * consumer the same envelope on either relay:
 *
 *   id check (404) → endpoint lookup (404 unknown or disabled, identically)
 *   → per-endpoint rate limit (429) → body cap (413)
 *   → registration handshake auto-reply (Slack, MS Graph, Meta, Dropbox; not for Teams)
 *   → verification (HMAC profile → 401; Teams Bot Connector token → 401/403/…)
 *   → CEL filter (fail open) → keep → 200
 *
 * Where the platform stores a row for the host to claim, this relay keeps the
 * delivery itself: it is logged for inspection and handed to the consumer
 * that owns the endpoint. Filtered deliveries are logged and never delivered.
 *
 * Inbound garbage never throws: every answer is a deliberate 2xx/4xx, and a
 * 5xx only means this host could not take the delivery now.
 */

import { trimTrailing } from './trim-trailing'
import type { WebhookEnvelope } from '@shared/lib/services/webhook-endpoint-schema'
import { evaluateFilter, filterContextFromEnvelope } from './filter'
import { TEAMS_ALGORITHM, usesTeamsVerification, verifyTeamsActivity, type TeamsAcknowledgement, type TeamsSigningKeys } from './microsoft-teams'
import { LOCAL_ENDPOINT_ID, type LocalWebhookEndpoint } from './endpoint-schema'
import { verifySignature } from './verification'

export const CUSTOM_WEBHOOK_TRIGGER_TYPE = 'CUSTOM_WEBHOOK'
/** As on the platform. */
export const MAX_BODY_BYTES = 1_000_000
const MAX_HEADER_COUNT = 64
const MAX_HEADER_VALUE_LENGTH = 1024
// Providers use short challenge tokens; capping the echo removes the
// reflected amplification a megabyte challenge would otherwise buy.
const MAX_CHALLENGE_ECHO_CHARS = 8192

export type IngestOutcome =
  | 'verified'
  | 'unverified'
  | 'handshake'
  | 'filtered'
  | 'signature_rejected'
  | 'activity_rejected'
  | 'verification_unavailable'
  | 'rate_limited'
  | 'not_found'
  | 'too_large'
  | 'bad_body'
  | 'lookup_error'
  | 'backlogged'

export type HandshakeType =
  | 'slack_url_verification'
  | 'dropbox_challenge'
  | 'meta_hub_challenge'
  | 'msgraph_validation_token'
  | 'zoom_url_validation'
  | 'sns_subscription_confirmation'

/** What ingest keeps: the endpoint, the request envelope, and whether the filter withheld it. */
export interface IngestDelivery {
  endpoint: LocalWebhookEndpoint
  envelope: WebhookEnvelope
  /** Logged, never delivered. */
  filtered: boolean
}

export interface IngestDeps {
  lookupEndpoint(id: string): Promise<LocalWebhookEndpoint | null>
  /** Counts a delivery against the endpoint's rate limit; false when it is over. */
  admit(endpointId: string): Promise<boolean>
  /**
   * Keeps a delivery: logs it and, unless filtered, hands it to its consumer.
   * False when the relay has no room for it now (the sender should retry).
   */
  keep(delivery: IngestDelivery): boolean
  /** The URL the sender posted to, as it signed it: the endpoint's public URL plus the query. */
  publicUrl(endpointId: string, search: string): string
  teamsKeys: TeamsSigningKeys
  nowSecs(): number
  log(fields: Record<string, unknown>): void
}

export interface IngestResult {
  response: Response
  outcome: IngestOutcome
  endpointId?: string
}

export function jsonMessage(message: string, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ message }, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

function plainOk(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function challengeEcho(text: string): Response {
  // Always text/plain + nosniff: a challenge is an attacker-controlled string
  // reflected back, so it must never be sniffable as HTML.
  return new Response(text.slice(0, MAX_CHALLENGE_ECHO_CHARS), {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' },
  })
}

function teamsResponse(ack: TeamsAcknowledgement): Response {
  return ack.body === null
    ? new Response(null, { status: ack.status })
    : Response.json(ack.body, { status: ack.status })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Registration handshakes, answered before verification (a profile is
 * usually not configured yet while a service registers the URL). The
 * capability URL is the gate: whoever may deliver an event may complete a
 * handshake. Zoom's encrypted challenge and SNS confirmation are recognized
 * but deliberately unanswered (one needs a pre-shared secret, the other would
 * mean fetching a URL the sender chose); they are kept so the attempt shows.
 */
export function detectHandshake(
  method: string,
  query: URLSearchParams,
  headers: Headers,
  bodyText: string | null,
): { type: HandshakeType; response: Response } | null {
  const validationToken = query.get('validationToken')
  if (validationToken !== null) return { type: 'msgraph_validation_token', response: challengeEcho(validationToken) }

  const hubChallenge = query.get('hub.challenge')
  if (hubChallenge !== null && (method === 'GET' || method === 'HEAD')) {
    // hub.verify_token is the registrant's own check, not ours.
    return { type: 'meta_hub_challenge', response: challengeEcho(hubChallenge) }
  }

  const challenge = query.get('challenge')
  if (challenge !== null && (method === 'GET' || method === 'HEAD')) {
    return { type: 'dropbox_challenge', response: challengeEcho(challenge) }
  }

  if ((headers.get('x-amz-sns-message-type') ?? '') === 'SubscriptionConfirmation') {
    return { type: 'sns_subscription_confirmation', response: plainOk() }
  }

  if (bodyText !== null && method === 'POST') {
    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      return null
    }
    if (isRecord(parsed)) {
      if (parsed.type === 'url_verification' && typeof parsed.challenge === 'string') {
        return { type: 'slack_url_verification', response: challengeEcho(parsed.challenge) }
      }
      if (parsed.event === 'endpoint.url_validation') return { type: 'zoom_url_validation', response: plainOk() }
    }
  }
  return null
}

// Kept envelopes stay free of U+0000, as on the platform (where Postgres jsonb
// refuses it), so an envelope reads the same from either relay.
function stripNul(value: string): string {
  return value.replaceAll('\u0000', '')
}

function headersToEnvelope(headers: Headers, omitAuthorization: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of headers.entries()) {
    if (omitAuthorization && key.toLowerCase() === 'authorization') continue
    if (count >= MAX_HEADER_COUNT) break
    out[key] = stripNul(value.length > MAX_HEADER_VALUE_LENGTH ? value.slice(0, MAX_HEADER_VALUE_LENGTH) : value)
    count += 1
  }
  return out
}

function queryToEnvelope(query: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of query.entries()) {
    const cleanKey = stripNul(key)
    if (!(cleanKey in out)) out[cleanKey] = stripNul(value)
  }
  return out
}

/** UTF-8 when it round-trips exactly (and holds no NUL), base64 otherwise. */
function decodeBody(bytes: Uint8Array): { body: string; encoding: 'utf8' | 'base64' } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (text.includes('\u0000')) return { body: Buffer.from(bytes).toString('base64'), encoding: 'base64' }
    return { body: text, encoding: 'utf8' }
  } catch {
    return { body: Buffer.from(bytes).toString('base64'), encoding: 'base64' }
  }
}

type CappedBodyRead = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'too_large' | 'unreadable'; error?: string }

/** Reads the body without ever buffering past the cap, whatever content-length claims. */
export async function readBodyCapped(request: Request, cap: number): Promise<CappedBodyRead> {
  if (!request.body) {
    try {
      const bytes = new Uint8Array(await request.arrayBuffer())
      return bytes.length > cap ? { ok: false, reason: 'too_large' } : { ok: true, bytes }
    } catch (e) {
      return { ok: false, reason: 'unreadable', error: String(e) }
    }
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > cap) {
        await reader.cancel().catch(() => {})
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
  } catch (e) {
    return { ok: false, reason: 'unreadable', error: String(e) }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes }
}

/**
 * Handles one delivery to `rawId` (the path segment after /hooks/). The
 * request's URL supplies the query; the public URL the sender signed comes
 * from `deps.publicUrl`, never from the Host header.
 */
export async function handleIngest(request: Request, rawId: string, deps: IngestDeps): Promise<IngestResult> {
  const method = request.method.toUpperCase()
  const result = (response: Response, outcome: IngestOutcome, endpointId?: string): IngestResult => ({ response, outcome, endpointId })
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return result(jsonMessage('Not found', 404), 'not_found')
  }

  let id: string
  try {
    id = decodeURIComponent(trimTrailing(rawId, '/'))
  } catch {
    return result(jsonMessage('Not found', 404), 'not_found')
  }
  if (!LOCAL_ENDPOINT_ID.test(id)) return result(jsonMessage('Not found', 404), 'not_found')

  // Unknown and disabled are indistinguishable to the sender.
  let endpoint: LocalWebhookEndpoint | null
  try {
    endpoint = await deps.lookupEndpoint(id)
  } catch (e) {
    deps.log({ event: 'hooks_lookup_error', endpoint_id: id, error: String(e) })
    return result(jsonMessage('Webhook processing failed', 502), 'lookup_error')
  }
  if (!endpoint || endpoint.status !== 'active') {
    if (endpoint) deps.log({ event: 'hooks_endpoint_disabled_hit', endpoint_id: endpoint.id })
    return result(jsonMessage('Not found', 404), 'not_found')
  }

  // After the lookup, so the limiter only ever counts real endpoints.
  if (!(await deps.admit(endpoint.id))) {
    deps.log({ event: 'hooks_rate_limited', endpoint_id: endpoint.id })
    return result(jsonMessage('Too many requests', 429, { 'retry-after': '60' }), 'rate_limited', endpoint.id)
  }

  const contentLength = parseInt(request.headers.get('content-length') ?? '', 10)
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    deps.log({ event: 'hooks_body_too_large', endpoint_id: endpoint.id, content_length: contentLength })
    return result(jsonMessage('Payload too large', 413), 'too_large', endpoint.id)
  }
  const read = await readBodyCapped(request, MAX_BODY_BYTES)
  if (!read.ok) {
    if (read.reason === 'too_large') {
      deps.log({ event: 'hooks_body_too_large', endpoint_id: endpoint.id })
      return result(jsonMessage('Payload too large', 413), 'too_large', endpoint.id)
    }
    deps.log({ event: 'hooks_body_unreadable', endpoint_id: endpoint.id, error: read.error })
    return result(jsonMessage('Unreadable request body', 400), 'bad_body', endpoint.id)
  }
  const bodyBytes = read.bytes
  const { body, encoding } = decodeBody(bodyBytes)
  const publicUrl = deps.publicUrl(endpoint.id, url.search)

  const teamsProfile = usesTeamsVerification(endpoint.verification) ? endpoint.verification : null
  const baseEnvelope = {
    method,
    url: publicUrl,
    query: queryToEnvelope(url.searchParams),
    // Microsoft's bearer token is checked here and kept nowhere.
    headers: headersToEnvelope(request.headers, !!teamsProfile),
    content_type: request.headers.get('content-type') ?? null,
    body,
    body_encoding: encoding,
    received_at: new Date(deps.nowSecs() * 1000).toISOString(),
  }

  // Teams authenticates every request, challenge-shaped ones included.
  const handshake = teamsProfile
    ? null
    : detectHandshake(method, url.searchParams, request.headers, encoding === 'utf8' ? body : null)
  if (handshake) {
    // Kept so the agent and the UI can see registration reached this host;
    // a full backlog never breaks the registration reply.
    const kept = deps.keep({
      endpoint,
      envelope: { kind: 'handshake', handshake_type: handshake.type, verified: false, ...baseEnvelope },
      filtered: false,
    })
    if (!kept) deps.log({ event: 'hooks_handshake_store_failed', endpoint_id: endpoint.id, handshake_type: handshake.type })
    deps.log({ event: 'hooks_handshake', endpoint_id: endpoint.id, handshake_type: handshake.type })
    return result(handshake.response, 'handshake', endpoint.id)
  }

  let verified = false
  let teamsAcknowledgement: TeamsAcknowledgement | undefined
  if (teamsProfile) {
    const teams = await verifyTeamsActivity(teamsProfile, method, request.headers.get('authorization'), body, deps.nowSecs(), deps.teamsKeys)
    if (!teams.ok) {
      const outcome: IngestOutcome = teams.status === 503 ? 'verification_unavailable'
        : teams.status === 401 || teams.status === 403 ? 'signature_rejected' : 'activity_rejected'
      deps.log({ event: 'hooks_teams_rejected', endpoint_id: endpoint.id, reason: teams.reason })
      return result(jsonMessage(teams.reason, teams.status), outcome, endpoint.id)
    }
    verified = true
    teamsAcknowledgement = teams.acknowledgement
  } else if (endpoint.verification !== null) {
    const check = await verifySignature(endpoint.verification, {
      bodyBytes,
      headers: request.headers,
      url: publicUrl,
      method,
      nowSecs: deps.nowSecs(),
    })
    if (check.outcome === 'failed') {
      deps.log({ event: 'hooks_signature_rejected', endpoint_id: endpoint.id, reason: check.reason })
      return result(jsonMessage('Invalid webhook signature', 401), 'signature_rejected', endpoint.id)
    }
    if (check.outcome === 'unsupported') {
      // The stored profile asks for a scheme this engine doesn't speak: the
      // event still flows, explicitly unverified.
      deps.log({ event: 'hooks_verification_unsupported', endpoint_id: endpoint.id, reason: check.reason })
    } else {
      verified = true
    }
  }

  // FAIL OPEN: only an explicit false withholds a delivery; errors ride along.
  let filter: { outcome: 'passed' | 'filtered' | 'error'; error?: string } | undefined
  if (endpoint.filterExp?.trim()) {
    const context = filterContextFromEnvelope({ kind: 'event', verified, ...baseEnvelope })
    const evaluation = context
      ? evaluateFilter(endpoint.filterExp, context)
      : ({ outcome: 'error', error: 'could not build filter context' } as const)
    filter = evaluation.outcome === 'error' ? { outcome: 'error', error: evaluation.error } : { outcome: evaluation.outcome }
    if (evaluation.outcome === 'error') deps.log({ event: 'hooks_filter_error', endpoint_id: endpoint.id, error: evaluation.error })
  }
  const isFiltered = filter?.outcome === 'filtered'

  const kept = deps.keep({
    endpoint,
    envelope: {
      kind: 'event',
      verified,
      ...(teamsAcknowledgement ? { verification_algorithm: TEAMS_ALGORITHM } : {}),
      ...(filter ? { filter } : {}),
      ...baseEnvelope,
    },
    filtered: isFiltered,
  })
  if (!kept) {
    // Nothing could take it now: the sender retries later, as it would after
    // any transient failure.
    deps.log({ event: 'hooks_backlogged', endpoint_id: endpoint.id })
    return result(jsonMessage('Webhook backlog is full; retry later', 503, { 'retry-after': '60' }), 'backlogged', endpoint.id)
  }

  deps.log({
    event: 'hooks_received',
    endpoint_id: endpoint.id,
    verified,
    filtered: isFiltered,
    ...(filter ? { filter: filter.outcome } : {}),
    body_bytes: bodyBytes.length,
  })

  const outcome: IngestOutcome = isFiltered ? 'filtered' : verified ? 'verified' : 'unverified'
  // Microsoft gets the result of its invoke, so a filtered action can't claim to be queued.
  if (isFiltered && teamsAcknowledgement) {
    return result(jsonMessage('Teams activity excluded by webhook filter', 403), outcome, endpoint.id)
  }
  return result(teamsAcknowledgement ? teamsResponse(teamsAcknowledgement) : plainOk(), outcome, endpoint.id)
}
