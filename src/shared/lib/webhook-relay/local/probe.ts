/**
 * Whether the public URL reaches this host's listener: the host issues a
 * one-time code, fetches `<public URL>/hooks/_probe?nonce=<code>`, and the
 * listener says whether it issued that code. Something else answering at the
 * URL (another server, another Gamut host, a proxy's error page) can't, so a
 * pass proves webhooks posted there arrive here.
 */

import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart } from '@shared/lib/app-state'
import type { WebhookRelayUrlTestResult } from '../settings-schema'

/** The route the probe is answered on, after `/hooks/`: no endpoint id can look like it. */
export const PROBE_PATH = '_probe'
export const PROBE_SERVICE = 'gamut-webhook-relay'
const PROBE_TIMEOUT_MS = 10_000

export interface UrlProbes {
  /** A new code, recognized once, for a couple of minutes. */
  issue(): Promise<string>
  /** Whether this host issued `nonce` and hasn't seen it answered yet. */
  recognize(nonce: string): Promise<boolean>
}

const issuedProbes = defineNamespace({
  name: 'webhook-relay:probe',
  consistency: 'strong',
  schema: z.literal(true),
  expiry: { ttlMs: 2 * 60_000, onUpdate: 'keep' },
})

/** Codes kept in AppState, so whichever process of the deployment answers the probe recognizes them. */
export const appStateUrlProbes: UrlProbes = {
  async issue() {
    const nonce = randomBytes(18).toString('base64url')
    await appState().insertIfAbsent(issuedProbes.key(digestKeyPart(nonce)), true)
    return nonce
  },
  async recognize(nonce) {
    if (!nonce || nonce.length > 64) return false
    return (await appState().consume(issuedProbes.key(digestKeyPart(nonce)))).consumed
  },
}

const probeAnswerSchema = z.object({ service: z.string(), probe: z.enum(['recognized', 'unknown']) }).loose()

/** Fetches the probe at `publicUrl` and says what answered. */
export async function probePublicUrl(publicUrl: string, probes: UrlProbes, fetchImpl: typeof fetch = fetch): Promise<WebhookRelayUrlTestResult> {
  const nonce = await probes.issue()
  const url = `${publicUrl}/hooks/${PROBE_PATH}`
  const started = Date.now()
  let response: Response
  try {
    // A redirect means the URL isn't where webhooks land: senders post and rarely follow one.
    response = await fetchImpl(`${url}?nonce=${encodeURIComponent(nonce)}`, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return { ok: false, url, reason: 'timeout', detail: `Nothing answered within ${PROBE_TIMEOUT_MS / 1000} seconds.` }
    }
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
    return { ok: false, url, reason: 'unreachable', detail: `${error instanceof Error ? error.message : String(error)}${cause}` }
  }
  const latencyMs = Date.now() - started
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, url, reason: 'unexpected_status', detail: `The URL answered HTTP ${response.status}${response.status >= 300 && response.status < 400 ? ' (a redirect)' : ''}.` }
  }
  const answer = probeAnswerSchema.safeParse(await response.json().catch(() => null))
  if (!answer.success || answer.data.service !== PROBE_SERVICE) {
    return { ok: false, url, reason: 'other_host', detail: 'Something answered at this URL, but not a Gamut webhook listener.' }
  }
  if (answer.data.probe !== 'recognized') {
    return { ok: false, url, reason: 'other_host', detail: 'A Gamut webhook listener answered, but not this host\'s.' }
  }
  return { ok: true, url, latencyMs }
}
