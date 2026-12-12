import type { ApiKeySettings } from '../config/settings'
import { APP_VERSION } from '../config/version'
import { NonRetryableError } from '../utils/retry'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, TransientStatusError, type WebProviderSettings } from './base-web-provider'
import { ContextSearchResponseSchema } from './context-response-schema'
import type { WebProviderId, WebSearchOptions, WebSearchResponse } from './types'

const SEARCH_URL = 'https://api.context.dev/v1/web/search'
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const REQUEST_BUDGET_MS = 25_000

class ContextSearchError extends NonRetryableError {}

async function readJson(response: Response, deadline: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new ContextSearchError('Context.dev returned an empty response')
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ContextSearchError('Context.dev did not answer in time')), Math.max(0, deadline - Date.now()))
  })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), timeout])
      if (done) break
      if (value.byteLength > MAX_RESPONSE_BYTES - size) {
        throw new ContextSearchError('Context.dev response exceeded the size limit')
      }
      chunks.push(value)
      size += value.byteLength
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch (error) {
    if (error instanceof ContextSearchError) throw error
    throw new ContextSearchError('Context.dev returned an unreadable response')
  } finally {
    clearTimeout(timer)
    // A stalled transport can leave cancellation pending after the operation deadline.
    await Promise.race([reader.cancel().catch(() => undefined), Promise.resolve()])
    reader.releaseLock()
  }
}

function bareDomains(domains?: string[]): string[] | undefined {
  if (!domains?.length) return undefined
  const normalized = domains.map((domain) => domain.trim().toLowerCase())
  if (normalized.some((domain) => !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain))) {
    throw new ContextSearchError('Context.dev search filters require bare domain names without paths or wildcards')
  }
  return normalized
}

// Model domain intent covers subdomains, as in You.com; operator site rules remain route-owned.
function withSubdomains(domains?: string[]): string[] | undefined {
  return domains?.flatMap((domain) => [domain, `*.${domain}`])
}

/** Keyed Context.dev search with Highlights; page reading stays with native WebFetch. */
export class ContextWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'context'
  readonly name = 'Context.dev'
  protected readonly settingsKeyField: keyof ApiKeySettings = 'contextApiKey'
  protected readonly envVarName = 'CONTEXT_DEV_API_KEY'

  protected override async statusError(response: Response): Promise<Error> {
    await Promise.race([response.body?.cancel().catch(() => undefined), Promise.resolve()])
    return super.statusError(response)
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    try {
      const cleanQuery = query.trim()
      if (!cleanQuery || Array.from(cleanQuery).length > 500) throw new ContextSearchError('Context.dev queries must contain 1–500 characters')
      if (opts.startPublishedDate || opts.endPublishedDate) throw new ContextSearchError('Context.dev does not support exact publication date filters')
      const includeDomains = bareDomains(opts.includeDomains)
      const excludeDomains = bareDomains(opts.excludeDomains)
      const count = this.clampNumResults(opts.numResults)
      const apiKey = await this.apiKeyFor(settings)
      if (!apiKey?.trim()) throw new ContextSearchError('Add a Context.dev API key in Settings → Web Search')
      const deadline = Date.now() + REQUEST_BUDGET_MS
      const raw = await this.fetchJson(SEARCH_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'User-Agent': `Gamut/${APP_VERSION}` },
        body: JSON.stringify({
          query: cleanQuery,
          numResults: excludeDomains ? 25 : Math.max(10, count),
          ...(includeDomains ? { includeDomains } : {}),
          highlightsOptions: { enabled: true, maxCharacters: 800 },
          timeoutOpts: { milliseconds: 20_000, behavior: 'fail' },
        }),
      }, (response) => readJson(response, deadline), deadline)
      const parsed = ContextSearchResponseSchema.safeParse(raw)
      if (!parsed.success) throw new ContextSearchError('Context.dev returned incomplete or invalid search results')
      const policy = { allowedSites: withSubdomains(includeDomains), blockedSites: withSubdomains(excludeDomains) }
      const results = parsed.data.results.filter((hit) => isUrlAllowed(hit.url, policy)).slice(0, count)
      let missingHighlights = 0
      const hits = results.map((hit) => {
        const passages = hit.highlights?.code === 'SUCCESS' ? hit.highlights.highlights?.map((passage) => passage.trim()).filter(Boolean).join('\n\n') : undefined
        if (!passages) missingHighlights += 1
        return { url: hit.url, title: hit.title, snippet: (passages || hit.description).slice(0, 800) }
      })
      return { hits, ...(missingHighlights ? { warnings: [`Highlights unavailable for ${missingHighlights} result(s); showing basic descriptions.`] } : {}) }
    } catch (error) {
      if (error instanceof ContextSearchError) throw error
      const status = error instanceof NonRetryableError || error instanceof TransientStatusError ? error.status : undefined
      throw new ContextSearchError(status ? `Context.dev search failed (HTTP ${status})` : 'Context.dev search request failed')
    }
  }

  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    try {
      await this.search('example.com', { numResults: 1 }, { apiKeys: { contextApiKey: apiKey } })
      return { valid: true }
    } catch (error) {
      return { valid: false, error: error instanceof ContextSearchError ? error.message : 'Context.dev key validation failed' }
    }
  }
}
