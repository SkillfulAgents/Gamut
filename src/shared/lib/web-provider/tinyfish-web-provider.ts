import { z } from 'zod'
import { APP_VERSION } from '../config/version'
import { NonRetryableError } from '../utils/retry'
import { BaseWebProvider, TransientStatusError, type WebProviderSettings } from './base-web-provider'
import { PageUnreadableError } from './page-unreadable-error'
import {
  TinyFishErrorSchema,
  TinyFishFetchResponseSchema,
  TinyFishSearchResponseSchema,
  tinyFishHttpUrl,
} from './tinyfish-response-schema'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchHit,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

const SEARCH_URL = 'https://api.search.tinyfish.ai'
const FETCH_URL = 'https://api.fetch.tinyfish.ai'
const USER_AGENT = `Gamut/${APP_VERSION}`
const CLIENT_NAME = 'gamut'
const MAX_QUERY_CHARS = 2000
const MAX_DOMAIN_FILTER_CHARS = 1000 // include_domains and exclude_domains together
const SNIPPET_MAX_LENGTH = 800
// In the cloud the agent's request to this host is cut at 30s, so each call gets one budget.
const REQUEST_BUDGET_MS = 25_000
// Below the budget, so a slow page comes back as a per-URL timeout instead of a dropped call.
const PER_URL_TIMEOUT_MS = 20_000
const DEFAULT_FETCH_CHARS = 100_000 // the fetch route's own cap
// Without ttl TinyFetch accepts a cached page of any age; one hour, as for Firecrawl.
const FETCH_CACHE_TTL_SECONDS = 3600
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/
const publicationDate = z.union([z.iso.date(), z.iso.datetime({ offset: true, local: true })])
const KEY_HINT = 'Ask the user to check the TinyFish API key under Settings → Web Search.'

class TinyFishError extends NonRetryableError {}

/** A domain the agent asked to include or exclude, as one host plus an optional path. */
interface SiteFilter {
  host: string
  path: string // '' or '/segment…', lowercase, without a trailing slash
  subdomainsOnly: boolean // `*.python.org`: its subdomains, not python.org itself
}

/** `https://www.GitHub.com/microsoft/` → github.com + /microsoft; null when no usable host. */
function parseSite(domain: string): SiteFilter | null {
  let rest = domain.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[?#]/)[0]
  const subdomainsOnly = rest.startsWith('*.')
  if (subdomainsOnly) rest = rest.slice(2)
  const slash = rest.indexOf('/')
  const path = slash === -1 ? '' : rest.slice(slash).replace(/\/+$/, '')
  const host = (slash === -1 ? rest : rest.slice(0, slash)).replace(/:\d+$/, '').replace(/\.+$/, '').replace(/^www\./, '')
  return HOSTNAME.test(host) ? { host, path, subdomainsOnly } : null
}

// Model domain intent covers subdomains, as for Context.dev and You.com.
function matchesSite(url: URL, site: SiteFilter): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  const sub = host.endsWith(`.${site.host}`)
  if (!(site.subdomainsOnly ? sub : sub || host === site.host)) return false
  if (!site.path) return true
  const path = url.pathname.toLowerCase().replace(/\/+$/, '')
  return path === site.path || path.startsWith(`${site.path}/`)
}

function keepHit(rawUrl: string, includes: SiteFilter[], excludes: SiteFilter[]): boolean {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (includes.length > 0 && !includes.some((site) => matchesSite(url, site))) return false
  return !excludes.some((site) => matchesSite(url, site))
}

function dateParam(value: string | undefined): string | undefined {
  if (!value) return undefined
  if (!publicationDate.safeParse(value).success) throw new TinyFishError('Invalid TinyFish search publication date filter')
  return value.match(DATE_PREFIX)?.[0]
}

function isoDate(value: string | null | undefined): string | undefined {
  return value && publicationDate.safeParse(value).success ? value : undefined
}

function hint(status: number, code: string | undefined): string {
  if (status === 401 || code === 'INVALID_API_KEY') return ` ${KEY_HINT}`
  if (status === 402) return ' The TinyFish account has no credits left. Ask the user to add credits, or to pick a different provider under Settings → Web Search.'
  if (status === 403) return ' TinyFish refused the request.'
  return ''
}

/**
 * Keyed TinyFish search + page fetch. The key (Settings or TINYFISH_API_KEY) goes in X-API-Key.
 * Search sends no location or language, so TinyFish uses its US/English default.
 */
export class TinyFishWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'tinyfish'
  readonly name = 'TinyFish'

  private async headers(settings?: WebProviderSettings): Promise<Record<string, string>> {
    const apiKey = (await this.apiKeyFor(settings))?.trim()
    if (!apiKey) throw new TinyFishError('Add a TinyFish API key in Settings → Web Search')
    // fetch() quotes a malformed header value in its error, which would leak the key.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new TinyFishError(`The TinyFish API key contains invalid characters. ${KEY_HINT}`)
    return { 'X-API-Key': apiKey, 'X-TF-Client-Name': CLIENT_NAME, 'User-Agent': USER_AGENT, Accept: 'application/json' }
  }

  /** TinyFish's error code for a failed call, plus what the user can do when only they can fix it. */
  protected override async statusError(res: Response): Promise<Error> {
    const parsed = TinyFishErrorSchema.safeParse(await res.json().catch(() => undefined))
    const code = parsed.success ? parsed.data.error?.code ?? undefined : undefined
    const safeCode = code && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined
    const message = `TinyFish request failed (HTTP ${res.status}${safeCode ? `, ${safeCode}` : ''}).${hint(res.status, safeCode)}`
    return res.status === 429 || res.status >= 500
      ? new TransientStatusError(message, res.status, res.headers)
      : new TinyFishError(message, res.status)
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const cleanQuery = query.trim()
    if (!cleanQuery || Array.from(cleanQuery).length > MAX_QUERY_CHARS) {
      throw new TinyFishError('TinyFish queries must contain 1–2,000 characters')
    }
    const count = this.clampNumResults(opts.numResults)
    const requested = opts.includeDomains ?? []
    const includes = requested.map(parseSite).filter((site): site is SiteFilter => site !== null)
    // Searching without a filter the agent asked for would return pages it ruled out.
    if (includes.length < requested.filter((domain) => domain.trim()).length) {
      return { hits: [], warnings: ['TinyFish needs requested domains as host names, such as docs.python.org.'] }
    }
    const excludeRequested = (opts.excludeDomains ?? []).filter((domain) => domain.trim())
    const excludes = excludeRequested.map(parseSite).filter((site): site is SiteFilter => site !== null)
    const after = dateParam(opts.startPublishedDate)
    const before = dateParam(opts.endPublishedDate)
    if (after && before && after > before) throw new TinyFishError('Invalid TinyFish search publication date filter')
    // TinyFish takes bare hosts; paths are matched here. A `*.` or path exclusion stays here too:
    // sending its host would drop more than was asked.
    const include = [...new Set(includes.map((site) => site.host))].join(',')
    const exclude = [...new Set(excludes.filter((site) => !site.path && !site.subdomainsOnly).map((site) => site.host))].join(',')
    const params = new URLSearchParams({ query: cleanQuery })
    if (include.length + exclude.length <= MAX_DOMAIN_FILTER_CHARS) {
      if (include) params.set('include_domains', include)
      if (exclude) params.set('exclude_domains', exclude)
    }
    if (after) params.set('after_date', after)
    if (before) params.set('before_date', before)
    const raw = await this.fetchJson(`${SEARCH_URL}?${params}`, {
      method: 'GET', redirect: 'manual', headers: await this.headers(settings),
    }, undefined, Date.now() + REQUEST_BUDGET_MS)
    const parsed = TinyFishSearchResponseSchema.safeParse(raw)
    if (!parsed.success) throw new TinyFishError('TinyFish returned invalid search results')
    const all: WebSearchHit[] = parsed.data.results
      .filter((r) => tinyFishHttpUrl.safeParse(r.url).success)
      .map((r) => {
        const publishedDate = isoDate(r.date)
        return {
          url: r.url,
          title: r.title ?? null,
          snippet: (r.snippet ?? '').slice(0, SNIPPET_MAX_LENGTH),
          ...(publishedDate ? { publishedDate } : {}),
        }
      })
    const kept = all.filter((hit) => keepHit(hit.url, includes, excludes))
    const warnings = kept.length < all.length ? ['Results outside the requested domains were removed.'] : []
    if (excludes.length < excludeRequested.length) warnings.push('Excluded domains that are not host names were ignored.')
    return { hits: kept.slice(0, count), ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const maxChars = this.clampMaxChars(opts.maxChars)
    const raw = await this.fetchJson(FETCH_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...await this.headers(settings), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        urls: [url], format: 'markdown', ttl: FETCH_CACHE_TTL_SECONDS, per_url_timeout_ms: PER_URL_TIMEOUT_MS,
      }),
    }, undefined, Date.now() + REQUEST_BUDGET_MS)
    const parsed = TinyFishFetchResponseSchema.safeParse(raw)
    if (!parsed.success) throw new TinyFishError('TinyFish returned an invalid page result')
    const failure = parsed.data.errors?.[0]
    const first = parsed.data.results[0]
    if (!first) {
      const code = failure?.error && /^[a-z_]{1,64}$/.test(failure.error) ? failure.error : undefined
      const status = typeof failure?.status === 'number' ? ` (HTTP ${failure.status})` : ''
      throw new PageUnreadableError(
        `TinyFish could not read the page${code ? `: ${code}${status}` : ''}. For JSON APIs or simple public pages, try curl from Bash.`,
      )
    }
    const text = first.text ?? ''
    if (!text.trim()) throw new PageUnreadableError('TinyFish found no readable text on this page.')
    let content = text
    if (maxChars !== undefined) {
      content = text.slice(0, maxChars)
    } else if (text.length > DEFAULT_FETCH_CHARS) {
      // The route cuts at the same cap, so the note has to fit inside it.
      const note = (kept: number) => `\n\n[The page continues: this is the first ${kept.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters.]`
      const kept = DEFAULT_FETCH_CHARS - note(DEFAULT_FETCH_CHARS).length
      content = `${text.slice(0, kept)}${note(kept)}`
    }
    const publishedDate = isoDate(first.published_date)
    return {
      url: first.final_url ?? url,
      title: first.title ?? null,
      content,
      ...(publishedDate ? { publishedDate } : {}),
      fetchedAt: new Date().toISOString(),
    }
  }

  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey.trim()) return { valid: false, error: 'API key is required' }
    try {
      await this.search('test', { numResults: 1 }, { apiKeys: { tinyfishApiKey: apiKey } })
      return { valid: true }
    } catch (error) {
      if (error instanceof TinyFishError && error.status === 401) {
        return { valid: false, error: 'Invalid API key' }
      }
      return { valid: false, error: error instanceof TinyFishError ? error.message : 'TinyFish key validation failed' }
    }
  }
}
