import type { ApiKeySettings } from '../config/settings'
import { APP_VERSION } from '../config/version'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, type WebProviderSettings } from './base-web-provider'
import {
  KeenableFetchResponseSchema,
  KeenableSearchResponseSchema,
  type KeenableSearchResult,
} from './keenable-response-schema'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchHit,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

const API_BASE = 'https://api.keenable.ai/v1'
// Keyless requests go to the /public endpoints, which require an app name in X-Keenable-Title.
const APP_TITLE = 'Gamut'
const USER_AGENT = `Gamut/${APP_VERSION}`
const SNIPPET_MAX_LENGTH = 800 // same excerpt budget as the Exa adapter; Keenable accepts 180..10000

/** An agent-requested domain covers that host and its subdomains (`python.org` keeps `docs.python.org`). */
function withSubdomains(domains: string[] | undefined): string[] | undefined {
  return domains?.flatMap((domain) => (domain.startsWith('*.') ? [domain] : [domain, `*.${domain}`]))
}

function searchHit(r: KeenableSearchResult): WebSearchHit {
  return {
    url: r.url,
    title: r.title ?? null,
    snippet: r.snippet || r.description || '',
    ...(r.published_at ? { publishedDate: r.published_at } : {}),
  }
}

/**
 * Keenable search + page fetch. Works without a key through the rate-limited /public endpoints;
 * a key (Settings or KEENABLE_API_KEY) switches to the account endpoints with X-API-Key.
 */
export class KeenableWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'keenable'
  readonly name = 'Keenable'
  protected readonly settingsKeyField: keyof ApiKeySettings = 'keenableApiKey'
  protected readonly envVarName = 'KEENABLE_API_KEY'

  private async request(path: 'search' | 'fetch', body: unknown, settings?: WebProviderSettings): Promise<unknown> {
    const apiKey = await this.apiKeyFor(settings)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    }
    if (apiKey) headers['X-API-Key'] = apiKey
    else headers['X-Keenable-Title'] = APP_TITLE
    const url = `${API_BASE}/${path}${apiKey ? '' : '/public'}`
    return this.fetchJson(url, { method: 'POST', headers, body: JSON.stringify(body) })
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const count = this.clampNumResults(opts.numResults)
    const includes = opts.includeDomains?.map((domain) => domain.replace(/^\*\./, ''))
    // Keenable's exclude_domains already covers subdomains. A `*.` exclusion must stay local,
    // because sending its parent would also drop the apex the caller kept.
    const excludes = opts.excludeDomains?.filter((domain) => !domain.startsWith('*.'))
    const raw = await this.request('search', {
      query,
      max_results: count,
      snippet_max_length: SNIPPET_MAX_LENGTH,
      disable_cards: true,
      // `site` takes one host. With several, search unrestricted and keep the requested hosts below.
      ...(includes?.length === 1 ? { site: includes[0] } : {}),
      ...(excludes?.length ? { exclude_domains: excludes } : {}),
      ...(opts.startPublishedDate ? { published_after: opts.startPublishedDate } : {}),
      ...(opts.endPublishedDate ? { published_before: opts.endPublishedDate } : {}),
    }, settings)
    const hits = KeenableSearchResponseSchema.parse(raw).results.map(searchHit)
    const sitePolicy = {
      allowedSites: withSubdomains(opts.includeDomains),
      blockedSites: withSubdomains(opts.excludeDomains),
    }
    const filtered = hits.filter((hit) => isUrlAllowed(hit.url, sitePolicy))
    const warnings = filtered.length < hits.length
      ? ['Results outside the requested domains were removed.']
      : []
    return { hits: filtered.slice(0, count), ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const maxChars = this.clampMaxChars(opts.maxChars)
    const raw = await this.request('fetch', {
      urls: [url],
      ...(maxChars != null ? { content: { max_chars: maxChars } } : {}),
    }, settings)
    const first = KeenableFetchResponseSchema.parse(raw).results[0]
    if (!first) throw new Error('Keenable returned no content for the requested URL.')
    if (first.error) {
      throw new Error(
        `Keenable could not read the page${first.error.message ? `: ${first.error.message}` : ''}. For JSON APIs or simple public pages, try curl from Bash.`,
      )
    }
    return {
      url: first.url,
      title: first.title ?? null,
      content: first.content ?? '',
      ...(first.published_at ? { publishedDate: first.published_at } : {}),
      ...(first.favicon ? { favicon: first.favicon } : {}),
      fetchedAt: new Date().toISOString(),
    }
  }

  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey.trim()) return { valid: false, error: 'API key is required' }
    return this.runValidation((signal) =>
      fetch(`${API_BASE}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'User-Agent': USER_AGENT },
        body: JSON.stringify({ query: 'test', max_results: 1 }),
        signal,
      }),
    )
  }
}
