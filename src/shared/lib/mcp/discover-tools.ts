import type { McpToolInfo } from './types'
import { mcpSafeFetch } from '@shared/lib/mcp/mcp-safe-fetch'
import { captureMessage } from '@shared/lib/error-reporting'

export class McpDiscoveryError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'McpDiscoveryError' }
}

const STATELESS_PROTOCOL_VERSION = '2026-07-28'
const CLIENT_INFO = { name: 'Gamut', version: '1.0.0' }
/** UnsupportedProtocolVersionError: a 2026-07-28-era server naming, in `data.supported`, the versions it speaks. */
const UNSUPPORTED_PROTOCOL_VERSION = -32022

interface JsonRpcError { code?: number; message?: string; data?: unknown }
interface JsonRpcReply<T = unknown> { result?: T; error?: JsonRpcError }

/**
 * Parse an MCP response that may be JSON or SSE (text/event-stream).
 * SSE responses contain lines like "event: message\ndata: {...}\n\n".
 */
export async function parseMcpResponse(res: Response): Promise<unknown> {
  const contentType = res.headers.get('content-type') || ''
  if (contentType.includes('text/event-stream')) {
    const text = await res.text()
    // Extract the last JSON-RPC message from SSE events
    const dataLines = text.split('\n').filter((line) => line.startsWith('data: '))
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        const json = JSON.parse(dataLines[i].slice(6))
        if (json.result !== undefined || json.id !== undefined) {
          return json
        }
      } catch {
        continue
      }
    }
    throw new Error('No valid JSON-RPC response found in SSE stream')
  }
  return res.json()
}

/**
 * Connect to an MCP server, initialize, and discover available tools.
 * Throws on failure.
 *
 * This is the canonical Streamable-HTTP MCP handshake used both by the
 * /api/remote-mcps connect route and by tooling that needs to verify a server
 * speaks MCP. Kept in @shared so the two cannot drift.
 */
export async function discoverTools(
  url: string,
  accessToken?: string | null,
  signal?: AbortSignal,
  /** `reportFailure: false` for a caller whose refusals are routine (the user pressing "Test connection"). */
  { reportFailure = true }: { reportFailure?: boolean } = {},
): Promise<McpToolInfo[]> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  }
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`
  }

  if (await supportsStatelessProtocol(url, headers, signal)) {
    return readTools(await mcpSafeFetch(url, statelessRequest('tools/list', 2, headers, signal)))
  }

  const initRes = await mcpSafeFetch(url, {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'Gamut', version: '1.0.0' },
      },
      id: 1,
    }),
  })

  if (!initRes.ok && !reportFailure) {
    await initRes.body?.cancel().catch(() => undefined)
    throw new McpDiscoveryError(`Initialize failed: ${initRes.status}`, initRes.status)
  }
  if (!initRes.ok) {
    // TEMP DIAGNOSTIC (remove after debugging the Lifetimely 401): capture the
    // resource server's own error reason and the token's claims (NOT the raw
    // token — claims alone can't authenticate, so they're safe to log).
    let body = ''
    try { body = await initRes.text() } catch { /* ignore */ }
    const wwwAuth = initRes.headers.get('WWW-Authenticate')
    let claims: unknown = null
    if (accessToken) {
      const parts = accessToken.split('.')
      if (parts.length === 3) {
        try {
          claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
        } catch { /* not a JWT */ }
      }
    }
    const tokenType = accessToken ? (claims ? 'jwt' : 'opaque-or-unparsable') : 'none'
    const diagnostic = {
      url,
      status: initRes.status,
      wwwAuthenticate: wwwAuth,
      body: body.slice(0, 1000),
      tokenType,
      tokenClaims: claims,
    }
    console.error('[mcp/discover] initialize failed', diagnostic)
    captureMessage('MCP initialize failed during tool discovery', {
      level: 'warning',
      tags: {
        area: 'remote-mcp',
        op: 'discover-tools',
        status: String(initRes.status),
        tokenType,
      },
      extra: diagnostic,
      // Group every occurrence into one Sentry issue regardless of which
      // server/status, so it's easy to find while debugging.
      fingerprint: ['mcp-discover-initialize-failed'],
    })
    throw new McpDiscoveryError(`Initialize failed: ${initRes.status}`, initRes.status)
  }

  const initBody = await parseMcpResponse(initRes) as JsonRpcReply
  if (initBody.error) {
    throw new McpDiscoveryError(`Initialize failed: ${describeRpcError(initBody.error)}`, initRes.status)
  }
  const mcpSessionId = initRes.headers.get('Mcp-Session-Id')

  const toolHeaders: Record<string, string> = { ...headers }
  if (mcpSessionId) {
    toolHeaders['Mcp-Session-Id'] = mcpSessionId
  }

  await mcpSafeFetch(url, {
    method: 'POST',
    signal,
    headers: toolHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  })

  const toolsRes = await mcpSafeFetch(url, {
    method: 'POST',
    signal,
    headers: toolHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/list',
      id: 2,
    }),
  })

  return readTools(toolsRes)
}

/**
 * MCP 2026-07-28 has no `initialize`: every request names its method in the
 * `Mcp-Method` header and carries the protocol version in `_meta`. Every
 * 2026-07-28 server answers `server/discover` with the versions it supports.
 * Older servers predate it and refuse it (an HTTP 4xx or a JSON-RPC error);
 * those, and a 401, get the classic `initialize` handshake.
 *
 * A server of this era that speaks only revisions later than ours says so, in
 * its `server/discover` result or in an UnsupportedProtocolVersionError. It
 * has no `initialize` either, so that is reported as what it is.
 */
async function supportsStatelessProtocol(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<boolean> {
  const res = await mcpSafeFetch(url, statelessRequest('server/discover', 1, headers, signal))
  // A refusal is read only when it is JSON: nothing says another body ends.
  if (!res.ok && !(res.headers.get('content-type') || '').includes('application/json')) {
    await res.body?.cancel().catch(() => undefined)
    return false
  }
  const reply = await parseMcpResponse(res).catch(() => null) as JsonRpcReply<{ supportedVersions?: unknown }> | null
  const offered = res.ok ? reply?.result?.supportedVersions : undefined
  if (Array.isArray(offered) && offered.includes(STATELESS_PROTOCOL_VERSION)) return true

  const refusal = reply?.error?.code === UNSUPPORTED_PROTOCOL_VERSION
    ? (reply.error.data as { supported?: unknown } | null | undefined)?.supported
    : undefined
  const later = [offered, refusal].find(onlyLaterVersions)
  if (later) {
    throw new McpDiscoveryError(
      `This server only speaks MCP protocol ${later.join(', ')}, which is newer than this app supports (${STATELESS_PROTOCOL_VERSION})`,
      res.status,
    )
  }
  return false
}

/** Revisions are dates, so they order as text. */
function onlyLaterVersions(versions: unknown): versions is string[] {
  return Array.isArray(versions) && versions.length > 0
    && versions.every((version) => typeof version === 'string' && version > STATELESS_PROTOCOL_VERSION)
}

/** A request in the MCP 2026-07-28 form: it stands alone, with no session before it. */
export function statelessRequest(method: string, id: number, headers: Record<string, string>, signal?: AbortSignal): RequestInit {
  return {
    method: 'POST',
    signal,
    headers: { ...headers, 'MCP-Protocol-Version': STATELESS_PROTOCOL_VERSION, 'Mcp-Method': method },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': STATELESS_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        },
      },
    }),
  }
}

async function readTools(res: Response): Promise<McpToolInfo[]> {
  if (!res.ok) {
    throw new McpDiscoveryError(`Tools list failed: ${res.status}`, res.status)
  }
  const body = await parseMcpResponse(res) as JsonRpcReply<{ tools?: McpToolInfo[] }>
  if (body.error) {
    throw new McpDiscoveryError(`Tools list failed: ${describeRpcError(body.error)}`, res.status)
  }
  return body.result?.tools || []
}

function describeRpcError(error: JsonRpcError): string {
  return `${error.message || 'JSON-RPC error'} (${error.code})`
}
