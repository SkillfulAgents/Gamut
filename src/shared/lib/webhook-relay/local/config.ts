/** The local relay's configuration; which relay a host runs is decided in selection.ts. */

export const DEFAULT_LOCAL_RELAY_PORT = 47901
export const DEFAULT_LOCAL_RELAY_HOST = '0.0.0.0'

export interface LocalWebhookRelayConfig {
  /** Origin plus optional path, without a trailing slash. */
  publicUrl: string
  /** Where the listener opens its port; unused where the deployment serves its routes itself. */
  port: number
  host: string
}

/** The public URL, normalized, or why it can't be one. */
export function parsePublicUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return { ok: false, error: `The public URL is not a URL: ${raw}` }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'The public URL must be an http(s) URL' }
  if (url.username || url.password) return { ok: false, error: 'The public URL must not carry credentials' }
  if (url.search || url.hash) return { ok: false, error: 'The public URL must not have a query or fragment' }
  return { ok: true, url: `${url.origin}${url.pathname.replace(/\/+$/, '')}` }
}
