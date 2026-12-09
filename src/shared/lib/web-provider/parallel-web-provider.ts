import { z } from 'zod'
import { APP_VERSION } from '../config/version'
import { parseMcpResponse } from '../mcp/discover-tools'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, TransientStatusError } from './base-web-provider'
import { PageUnreadableError } from './page-unreadable-error'
import {
  ParallelFetchResponseSchema,
  ParallelInitializeSchema,
  ParallelRpcResponseSchema,
  ParallelSearchResponseSchema,
  ParallelToolResultSchema,
  ParallelToolsSchema,
  type ParallelToolResult,
} from './parallel-response-schema'
import type { WebFetchOptions, WebFetchResult, WebProviderId, WebSearchOptions, WebSearchResponse } from './types'

const MCP_URL = 'https://search.parallel.ai/mcp'
const PROTOCOL_VERSION = '2025-03-26'
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 24 * 60 * 60 * 1000

// A page Parallel has to load live can take longer than the shared 15s request timeout, and in the
// cloud the agent's request to this host is cut at 30s. So a fetch gets one budget for all of its
// requests, and closing the session gets a short one of its own after it.
const FETCH_BUDGET_MS = 25_000
const CLOSE_BUDGET_MS = 1_000
const MAX_ERROR_DETAIL_CHARS = 300
const UNEXPECTED_REPLY = 'Parallel sent a reply in an unexpected format'

/** An agent-requested domain covers that host and its subdomains (`python.org` keeps `docs.python.org`). */
function withSubdomains(domains: string[] | undefined): string[] | undefined {
  return domains?.flatMap((domain) => (domain.startsWith('*.') ? [domain] : [domain, `*.${domain}`]))
}

/** A JSON-RPC error, which arrives in an HTTP 200. `detail` is the server's own message. */
class ParallelRpcError extends Error {
  constructor(code: number, readonly detail: string) {
    super(`Parallel MCP error (${code})`)
    this.name = 'ParallelRpcError'
  }
}

function toolText(result: ParallelToolResult): string | undefined {
  return result.content.find((part) => part.type === 'text' && part.text)?.text
}

/** The tool's data: structured when the server sends it, else the JSON in its text part. */
function toolData(result: ParallelToolResult): unknown {
  if (result.structuredContent != null) return result.structuredContent
  const text = toolText(result)
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new Error(UNEXPECTED_REPLY, { cause })
  }
}

function withDetail(message: string, detail: string | undefined): string {
  const line = detail?.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_DETAIL_CHARS)
  return line ? `${message}: ${line}` : message
}

/** Say what went wrong in words the agent can act on; anything already readable passes through. */
function readableFetchError(err: unknown): unknown {
  if (err instanceof TransientStatusError && err.status === 429) {
    return new Error(
      "Parallel's free usage limit was reached (HTTP 429). Try again later, or pick a different provider under the Web provider setting in Settings.",
      { cause: err },
    )
  }
  if (err instanceof ParallelRpcError) return new Error(withDetail(err.message, err.detail), { cause: err })
  if (err instanceof z.ZodError || err instanceof SyntaxError) {
    return new Error(UNEXPECTED_REPLY, { cause: err })
  }
  return err
}

/** Opt-in anonymous Search MCP. No saved key or inherited credential is consulted. */
export class ParallelWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'parallel'
  readonly name = 'Parallel'
  protected readonly settingsKeyField = undefined
  protected readonly envVarName = undefined

  async validateKey(): Promise<{ valid: boolean; error?: string }> {
    return { valid: false, error: 'Parallel Search MCP does not require an API key.' }
  }

  async search(query: string, opts: WebSearchOptions): Promise<WebSearchResponse> {
    const constraints = [
      opts.includeDomains?.length ? `Only include domains: ${opts.includeDomains.join(', ')}.` : '',
      opts.excludeDomains?.length ? `Exclude domains: ${opts.excludeDomains.join(', ')}.` : '',
      opts.startPublishedDate ? `Published on or after ${opts.startPublishedDate}.` : '',
      opts.endPublishedDate ? `Published on or before ${opts.endPublishedDate}.` : '',
    ].filter(Boolean)
    const toolResult = await this.callTool('web_search', {
      objective: [query, ...constraints].join('\n'), search_queries: [query],
    })
    if (toolResult.isError) throw new Error('Parallel Search MCP search failed')
    const parsed = ParallelSearchResponseSchema.parse(toolData(toolResult))
    const warnings = parsed.warnings?.map((warning) => warning.message) ?? []
    const start = opts.startPublishedDate ? Date.parse(opts.startPublishedDate) : undefined
    // A date-only end date covers that whole day, not just its first millisecond.
    const end = opts.endPublishedDate
      ? Date.parse(opts.endPublishedDate) + (DATE_ONLY.test(opts.endPublishedDate) ? DAY_MS - 1 : 0)
      : undefined
    if ((start !== undefined && !Number.isFinite(start)) || (end !== undefined && !Number.isFinite(end))) {
      throw new Error('Invalid Parallel search publication date filter')
    }
    const hits = parsed.results.map((result) => ({
      url: result.url, title: result.title ?? null, snippet: result.excerpts.join('\n\n'),
      ...(result.publish_date ? { publishedDate: result.publish_date } : {}),
    }))
    const sitePolicy = {
      allowedSites: withSubdomains(opts.includeDomains),
      blockedSites: withSubdomains(opts.excludeDomains),
    }
    const filtered = hits.filter((hit) => {
      if (!isUrlAllowed(hit.url, sitePolicy)) return false
      // Undated results are kept: only a known publication date outside the range removes a hit.
      const published = hit.publishedDate ? Date.parse(hit.publishedDate) : NaN
      if (!Number.isFinite(published)) return true
      return (start === undefined || published >= start) && (end === undefined || published <= end)
    })
    if (filtered.length < hits.length) warnings.push('Results outside the requested domain or publication date filters were removed.')
    return { hits: filtered.slice(0, this.clampNumResults(opts.numResults)), ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions): Promise<WebFetchResult> {
    try {
      const toolResult = await this.callTool(
        'web_fetch', { urls: [url], full_content: true }, Date.now() + FETCH_BUDGET_MS,
      )
      if (toolResult.isError) throw new Error(withDetail('Parallel page fetch failed', toolText(toolResult)))
      const { results, errors } = ParallelFetchResponseSchema.parse(toolData(toolResult))
      const page = results[0]
      if (!page?.full_content?.trim()) {
        const error = errors?.[0]
        const status = error?.http_status_code ? `, HTTP ${error.http_status_code}` : ''
        throw new PageUnreadableError(error
          ? `Parallel could not read this page (${error.error_type}${status})`
          : 'Parallel returned no content for this page')
      }
      return {
        url: page.url,
        title: page.title ?? null,
        // web_fetch takes no length limit for full content.
        content: page.full_content.slice(0, this.clampMaxChars(opts.maxChars)),
        ...(page.publish_date ? { publishedDate: page.publish_date } : {}),
        fetchedAt: new Date().toISOString(),
      }
    } catch (err) {
      throw readableFetchError(err)
    }
  }

  /**
   * Run one tool in its own MCP session: handshake, check the server offers the tool, call it, close.
   * `deadline` bounds all of it (see fetchJson); without one each request has the shared timeout.
   */
  private async callTool(
    name: string, args: Record<string, unknown>, deadline?: number,
  ): Promise<ParallelToolResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': `Gamut/${APP_VERSION}`,
    }
    let sessionId: string | null = null
    const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      const raw = await this.fetchJson(MCP_URL, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
      }, async (res) => {
        if (method === 'initialize') {
          sessionId = res.headers.get('Mcp-Session-Id')
          if (sessionId) headers['Mcp-Session-Id'] = sessionId
        }
        return parseMcpResponse(res)
      }, deadline)
      const response = ParallelRpcResponseSchema.parse(raw)
      if (response.error) throw new ParallelRpcError(response.error.code, response.error.message)
      if (response.id !== id) throw new Error('Parallel returned a mismatched MCP response')
      return response.result
    }

    try {
      ParallelInitializeSchema.parse(await rpc(1, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {}, clientInfo: { name: 'Gamut', version: APP_VERSION },
      }))
      headers['MCP-Protocol-Version'] = PROTOCOL_VERSION
      if (sessionId) headers['Mcp-Session-Id'] = sessionId
      await this.fetchJson(MCP_URL, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }, async (res) => { await res.body?.cancel(); return undefined }, deadline)
      const tools = ParallelToolsSchema.parse(await rpc(2, 'tools/list'))
      if (!tools.tools.some((tool) => tool.name === name)) {
        throw new Error(`Parallel Search MCP did not advertise ${name}`)
      }
      return ParallelToolResultSchema.parse(await rpc(3, 'tools/call', { name, arguments: args }))
    } finally {
      // A fresh session per call avoids stale shared state and releases server-side resources.
      if (sessionId) {
        await this.fetchJson(MCP_URL, { method: 'DELETE', headers }, async (res) => {
          await res.body?.cancel(); return undefined
        }, deadline === undefined ? undefined : Date.now() + CLOSE_BUDGET_MS).catch(() => undefined)
      }
    }
  }
}
