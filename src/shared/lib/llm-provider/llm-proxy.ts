import { CredentialRefreshError } from '../../../../agent-container/src/credential-refresh-error'
import { normalizeCodexRequest, codexCacheId, collectCodexResponse, CodexResponseError } from './llm-proxy-codex'
import { grokClientVersion, normalizeGrokResponses, withGrokClientVersion } from './llm-proxy-grok'
import { isKimiPlanLimit } from './llm-proxy-kimi'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { llmProxyConfigSchema, proxyCredentialSchema, type LlmProxyConfig, type ProxyCredential } from './llm-proxy-schema'
import { expandDeferredTools } from './llm-proxy-tools'

type Json = Record<string, unknown>
const requestSchema = z.object({ model: z.string().min(1), messages: z.array(z.unknown()), stream: z.boolean().optional() }).passthrough()

export interface LlmProxyAdapter {
  // Provider-specific compatibility stays outside the shared wire codecs.
  request?(body: Json): Json
  upstreamRequest?(body: Json): Json
}
export type NativeConfig = { format: 'native'; url: URL; headers: Headers }

function postMessages(url: string | URL, headers: HeadersInit, body: BodyInit, signal: AbortSignal) {
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers, body, signal, redirect: 'error', duplex: 'half' }
  return fetch(url, init)
}

export interface LlmProxyOptions {
  llmProviderId: string
  config: LlmProxyConfig | NativeConfig
  onQuota?: (error: unknown) => void
  adapter?: LlmProxyAdapter
  refreshCredential?: (current: ProxyCredential, rejected: boolean) => Promise<ProxyCredential>
}
export function createMessageProxy(options: LlmProxyOptions) {
  const target = options.config
  if (target.format === 'native') {
    return { send: async (req: Request) => {
      if (!req.body) return sendError(400, 'Missing Messages request')
      return postMessages(target.url, target.headers, req.body, req.signal)
    } }
  }
  const config = llmProxyConfigSchema.parse(target)
  let credential = config.credential
  let refreshing: Promise<ProxyCredential> | undefined
  let refreshFailure: { error: CredentialRefreshError; generation: number; retryAt: number } | undefined
  async function refresh(previous: ProxyCredential, rejected: boolean): Promise<void> {
    if (!options.refreshCredential) return
    if (credential !== previous) return
    if (refreshFailure?.generation === previous.generation && refreshFailure.retryAt > Date.now()) throw refreshFailure.error
    refreshing ??= options.refreshCredential(previous, rejected).then(value => {
      if (credential === previous) credential = proxyCredentialSchema.parse(value)
      return credential
    }).catch(error => {
      if (credential !== previous) return credential
      const safe = error instanceof CredentialRefreshError ? error : new CredentialRefreshError()
      refreshFailure = { error: safe, generation: previous.generation, retryAt: safe.status === 401 ? Infinity : Date.now() + 30_000 }
      throw safe
    }).finally(() => { refreshing = undefined })
    await refreshing
  }
  async function send(req: Request): Promise<Response> {
    const parsed: unknown = await req.json().catch(() => null)
    const abort = new AbortController()
    const signal = AbortSignal.any([req.signal, abort.signal])
    try {
      const {
        messagesRequestToResponses, responsesResponseToMessages, responsesStreamToMessagesStream,
        messagesRequestToChatCompletions, chatCompletionsResponseToMessages, chatCompletionsStreamToMessagesStream,
        responsesErrorToMessagesError, toolNameRestoreMap,
      } = await import('llm-endpoint-translation')
      const validated = requestSchema.safeParse(parsed)
      if (!validated.success) { return sendError(400, 'Invalid Messages request') }
      // Read before translation: the wire codecs drop Messages metadata.
      const sessionId = requestSessionId(req, validated.data)
      let body: Json = expandDeferredTools(validated.data)
      // Also upgrade already-issued Grok runtime descriptors that still say
      // Messages: that endpoint loses call boundaries in parallel tool streams.
      const format = config.adapter === 'grok' ? 'responses' : config.format
      body = options.adapter?.request?.(body) ?? body
      const tools = Array.isArray(body.tools) ? body.tools as Json[] : []
      // Never silently drop hosted capabilities that the selected wire cannot execute.
      if (format !== 'messages' && tools.some(tool =>
        !tool.input_schema && !(format === 'responses' && String(tool.type).startsWith('web_search')))) {
        return sendError(400, 'This provider does not support the requested hosted tool; use an MCP tool instead')
      }
      if (config.maxOutputTokens && typeof body.max_tokens === 'number') {
        body = { ...body, max_tokens: Math.min(body.max_tokens, config.maxOutputTokens) }
      }
      const replyOptions = { model: validated.data.model, toolNames: toolNameRestoreMap(body), reasoningReplayScope: '' }
      const path = format === 'responses' ? '/responses' : format === 'chat-completions' ? '/chat/completions' : '/messages'
      const request = () => {
        const account = credential.accountId ?? createHash('sha256').update(credential.accessToken).digest('hex')
        // The codec reserves colons; rebuild the account-bound scope on auth retry.
        const scope = createHash('sha256').update(JSON.stringify([options.llmProviderId, account, config.baseUrl, body.model])).digest('hex')
        replyOptions.reasoningReplayScope = scope
        let upstreamBody = format === 'responses'
          ? messagesRequestToResponses(body, { reasoningReplayScope: scope,
            ...(config.omitReasoningEffort ? { mapReasoningEffort: () => undefined } : {}) }).body
          : format === 'chat-completions'
            ? messagesRequestToChatCompletions(body, {
              tokenLimitField: config.chatTokenLimitField,
              ...(config.omitReasoningEffort ? { mapReasoningEffort: () => undefined } : {}),
            }) : body
        upstreamBody = options.adapter?.upstreamRequest?.(upstreamBody) ?? upstreamBody
        if (config.adapter === 'grok') upstreamBody = normalizeGrokResponses(upstreamBody)
        const codexCache = config.adapter === 'codex' ? codexCacheId(sessionId, upstreamBody.instructions) : undefined
        if (config.adapter === 'codex') upstreamBody = normalizeCodexRequest(upstreamBody, req.headers.get('x-superagent-speed') === 'fast', codexCache)
        return postMessages(`${config.baseUrl.replace(/\/$/, '')}${path}`, {
            'content-type': 'application/json', ...(format === 'messages' ? { 'anthropic-version': '2023-06-01' } : {}),
            ...config.headers, ...(config.adapter === 'codex' && credential.accountId ? { 'ChatGPT-Account-ID': credential.accountId } : {}),
            ...(config.adapter === 'grok' && grokClientVersion.current ? { 'x-grok-client-version': grokClientVersion.current } : {}),
            ...(codexCache ? { 'session-id': codexCache } : {}),
            // Grok CLI pins a conversation to the server holding its cache with this header.
            ...(config.adapter === 'grok' && sessionId ? { 'x-grok-conv-id': sessionId } : {}),
            ...(config.credentialHeader ? { [config.credentialHeader]: credential.accessToken } : {}),
            authorization: `Bearer ${credential.accessToken}`,
          }, JSON.stringify(upstreamBody), signal)
      }
      if (credential.expiresAt !== undefined && credential.expiresAt <= Date.now() + 30_000) await refresh(credential, false)
      const sent = credential
      let upstream = config.adapter === 'grok' ? await withGrokClientVersion(grokClientVersion, () => request()) : await request()
      // Only a pre-stream authentication rejection may replay a request. No quota,
      // network or mid-stream retries, and the app remains the refresh authority.
      let rejection: unknown
      if (upstream.status === 401 && options.refreshCredential) {
        rejection = upstreamErrorBody(await upstream.text().catch(() => ''))
        if (!(config.adapter === 'kimi' && isKimiPlanLimit(rejection))) {
          rejection = undefined
          await refresh(sent, true)
          upstream = await request()
        }
      }
      if (!upstream.ok) {
        const error = rejection ?? upstreamErrorBody(await upstream.text().catch(() => ''))
        if (upstream.status === 429) options.onQuota?.(error)
        return Response.json(responsesErrorToMessagesError(error, upstream.status), { status: upstream.status })
      }
      if (validated.data.stream) {
        if (!upstream.body) throw new Error('Missing upstream stream')
        const stream = format === 'responses' ? responsesStreamToMessagesStream(upstream.body, replyOptions)
          : format === 'chat-completions' ? chatCompletionsStreamToMessagesStream(upstream.body, replyOptions) : upstream.body
        return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
      }
      const json = config.adapter === 'codex' ? await collectCodexResponse(upstream, abort) : await upstream.json() as Json
      return Response.json(format === 'responses' ? responsesResponseToMessages(json, replyOptions)
        : format === 'chat-completions' ? chatCompletionsResponseToMessages(json, replyOptions) : json)
    } catch (error) {
      abort.abort()
      if (error instanceof CodexResponseError) {
        const { responsesErrorToMessagesError } = await import('llm-endpoint-translation')
        if (error.status === 429) options.onQuota?.(error.body)
        return Response.json(responsesErrorToMessagesError(error.body, error.status), {
          status: error.status, headers: error.retryable ? {} : { 'x-should-retry': 'false' },
        })
      }
      return error instanceof CredentialRefreshError ? sendError(error.status, error.message) : sendError(502, 'Provider proxy request failed')
    }
  }
  return { send }
}

/** Vendors disagree on error envelopes: {error: {message}}, {error: "…"} (Grok),
 * {detail: "…"} (Codex) or plain text. Keep their message instead of "Upstream error".
 */
export function upstreamErrorBody(text: string): unknown {
  let body: unknown
  try { body = JSON.parse(text) } catch {
    const message = text.trim().slice(0, 1000)
    return message ? { error: { message } } : {}
  }
  const value = body !== null && typeof body === 'object' ? body as Json : {}
  const message = typeof value.error === 'string' ? value.error : typeof value.detail === 'string' ? value.detail : undefined
  return message ? { error: { message } } : body
}

/** The SDK names its session in a header and again in metadata.user_id (a JSON string). */
function requestSessionId(req: Request, body: Json): string | undefined {
  const header = req.headers.get('x-claude-code-session-id')
  if (typeof header === 'string' && header) return header
  const userId = (body.metadata as Json | undefined)?.user_id
  if (typeof userId !== 'string') return undefined
  try {
    const sessionId = (JSON.parse(userId) as Json).session_id
    return typeof sessionId === 'string' && sessionId ? sessionId : undefined
  } catch { return undefined }
}

function sendError(status: number, message: string): Response {
  const type = status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : status === 413 ? 'request_too_large' : status === 400 ? 'invalid_request_error' : 'api_error'
  return Response.json({ type: 'error', error: { type, message } }, { status })
}
