import { routeMessages } from '@shared/lib/llm-provider/route-messages'
import { bodyLimit } from 'hono/body-limit'
import { bindLaunch, launchingConnection } from '@shared/lib/llm-provider/launch-binding'
import { getPlatformContainerToken } from '@shared/lib/platform-attribution/container-token'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { CredentialRefreshError } from '../../../agent-container/src/credential-refresh-error'
import { resolveConnectionCredential } from '@shared/lib/llm-provider/connection-credentials'
import { Hono } from 'hono'
import { z } from 'zod'
import { IsAgent } from '../middleware/auth'
import { agents } from '@shared/lib/agent-actor'
import { resolveSelectionHierarchyFrom, storedSelection, getConnection, providerForConnection } from '@shared/lib/llm-provider/connections'
import {
  connectionRuntime,
} from '@shared/lib/llm-provider/connection-runtime'
import { getSettings } from '@shared/lib/config/settings'

const routes = new Hono()
routes.use('*', IsAgent())
routes.onError((error, c) => {
  if (!(error instanceof CredentialRefreshError)) throw error
  if (error.status === 503) c.header('Retry-After', '30')
  return c.json({ error: error.message, code: error.status === 401 ? 'provider_reconnect_required' : 'provider_refresh_unavailable' }, error.status)
})
const requestSchema = z.object({
  sessionId: z.string().min(1),
  llmProviderId: z.string().optional(),
  rejectedGeneration: z.number().int().optional(),
})
/** A settled read's value, or its failure thrown where the read used to be awaited. */
function valueOf<T>(read: PromiseSettledResult<T>): T {
  if (read.status === 'rejected') throw read.reason
  return read.value
}
routes.post('/bind', async c => {
  const input = z.object({ launch: z.uuid(), sessionId: z.uuid() }).safeParse(await c.req.json())
  if (!input.success) return c.json({ error: 'Invalid session binding' }, 400)
  const slug = c.get('agentSlug' as never) as string
  if (!await bindLaunch(slug, input.data.launch, input.data.sessionId)) return c.notFound()
  return c.body(null, 204)
})

function relay(response: Response) {
  const headers = new Headers({ 'cache-control': 'no-store' })
  for (const [name, value] of response.headers) {
    if (['content-type', 'retry-after', 'x-should-retry', 'request-id', 'content-disposition'].includes(name) ||
      name.startsWith('anthropic-ratelimit-') || name.startsWith('x-ratelimit-')) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}

routes.all('/platform/v1/*', async c => {
  const url = URL.parse(c.req.url)
  if (!url) return c.notFound()
  const path = url.pathname.slice(url.pathname.indexOf('/platform/v1/') + '/platform'.length)
  if (!/^\/v1\/(?:replicate|exa|apollo|x|openai\/audio)\/[a-zA-Z0-9_./:-]+$/.test(path)) return c.notFound()
  const slug = c.get('agentSlug' as never) as string
  const token = await getPlatformContainerToken(slug, await getSettings())
  if (!token) return c.notFound()
  const headers = new Headers({ authorization: `Bearer ${token}`, 'x-superagent-agent-id': slug })
  for (const name of ['content-type', 'prefer']) {
    const value = c.req.header(name)
    if (value) headers.set(name, value)
  }
  const init: RequestInit & { duplex: 'half' } = {
    method: c.req.method, headers, body: c.req.raw.body, signal: c.req.raw.signal, redirect: 'error', duplex: 'half',
  }
  return relay(await fetch(`${getPlatformProxyBaseUrl()}${path}${url.search}`, init))
})

async function sessionProvider(slug: string, sessionId: string) {
  const actor = await agents.require(slug)
  const [known, metadata, settings] = await Promise.all([
    actor.sessions.isKnown(sessionId), actor.sessions.metadata(sessionId), getSettings(),
  ])
  const launch = metadata?.createdAt ? undefined : await launchingConnection(slug, sessionId)
  if (!launch && !known) return null
  const id = launch ?? metadata?.llmProviderId
  if (!id) return null
  const row = await getConnection(id)
  const switches = metadata?.modelSwitches ?? (launch ? [] : undefined)
  return row ? { id, row, actor, switches, provider: providerForConnection(row), settings } : null
}

const maxBodyBytes = 32 * 1024 * 1024
routes.use('/s/:sessionId/media/*', bodyLimit({ maxSize: maxBodyBytes }))
routes.on(['GET', 'POST'], '/s/:sessionId/*', async c => {
  const slug = c.get('agentSlug' as never) as string
  const sessionId = c.req.param('sessionId')
  const path = c.req.path.split(`/s/${encodeURIComponent(sessionId)}/`)[1]
  const media = path?.startsWith('media/')
  const countTokens = path === 'v1/messages/count_tokens'
  if (!media && (c.req.method !== 'POST' || (!countTokens && path !== 'v1/messages'))) return c.notFound()
  const session = await sessionProvider(slug, sessionId)
  if (!session) return c.notFound()
  if (media) {
    if (!session.provider.sendAgentMedia) return c.notFound()
    return relay(await session.provider.sendAgentMedia(path.slice(5), c.req.raw))
  }
  if (session.id !== c.req.header('x-gamut-connection')) return c.json({ error: 'Session connection changed' }, 409)
  const raw = c.req.raw
  if (!raw.body) return c.json({ error: 'Missing Messages request' }, 400)
  if (Number(raw.headers.get('content-length')) > maxBodyBytes) return c.body(null, 413)
  let bytes = 0
  const body = raw.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > maxBodyBytes) throw new Error('Messages request too large')
      controller.enqueue(chunk)
    },
  }))
  const init: RequestInit & { duplex: 'half' } = { body, duplex: 'half' }
  const name = session.provider.id === 'platform' || session.settings.modelRoutes?.length ? (await agents.get(slug))?.name : undefined
  try {
    const response = await routeMessages(session, {
      request: new Request(raw, init), connectionId: session.id, agent: { id: slug, name }, settings: session.settings, countTokens,
    }, async (change, provider) => {
      await session.actor.sessions.recordModelSwitch(sessionId, change)
      await session.actor.sessions.recordRuntime(sessionId, { provider: provider.id })
      await session.actor.sessions.broadcastUpdate(sessionId)
    })
    return bytes > maxBodyBytes ? c.body(null, 413) : relay(response)
  } catch (error) {
    if (bytes > maxBodyBytes) return c.body(null, 413)
    throw error
  }
})

routes.post('/resolve', async (c) => {
  const parsed = requestSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid credential request' }, 400)
  const input = parsed.data
  const slug = c.get('agentSlug' as never) as string
  const actor = await agents.require(slug)
  // The four reads do not depend on each other, so they are in flight together:
  // where each is a round trip, the callback waits for one, not four. Their
  // outcomes are then taken in the order the reads used to run, so an unknown
  // session is still a 404 whatever the other reads did, and the first failure
  // in that order is still the one reported.
  const [known, metadataRead, preferencesRead, settingsRead] = await Promise.allSettled([
    actor.sessions.isKnown(input.sessionId),
    actor.sessions.metadata(input.sessionId),
    actor.config.get('preferences'),
    // One settings read per callback: the selection and the runtime use it.
    getSettings(),
  ])
  if (!valueOf(known)) return c.json({ error: 'Session not found' }, 404)
  const metadata = valueOf(metadataRead)
  const preferences = valueOf(preferencesRead)
  const settings = valueOf(settingsRead)
  const selected = await resolveSelectionHierarchyFrom(
    settings,
    await storedSelection(metadata?.model, metadata?.llmProviderId, settings),
    await storedSelection(preferences?.defaultModel, preferences?.defaultLlmProviderId, settings)
  )
  // The caller cannot nominate another connection. The app resolves the
  // authenticated agent's current session binding on every callback.
  c.header('Cache-Control', 'no-store')
  if (input.llmProviderId && input.llmProviderId !== selected.llmProviderId)
    return c.json({ error: 'Session connection changed' }, 409)
  if (input.rejectedGeneration !== undefined) await resolveConnectionCredential(selected.llmProviderId, input.rejectedGeneration)
  const runtime = await connectionRuntime(selected, slug, settings)
  // A cold resume can select a replacement for a missing or retired binding.
  if (metadata?.llmProviderId !== selected.llmProviderId) {
    await actor.sessions.updateMetadata(input.sessionId, { llmProviderId: selected.llmProviderId, model: selected.model })
  }
  // The session's errors and analytics are read with it: only its non-secret facts.
  await actor.sessions.recordRuntime(input.sessionId, { provider: runtime.provider })
  return c.json(runtime)
})
// Boot prewarming is bound to the authenticated agent's default. The container
// cannot use this endpoint to choose an arbitrary personal provider.
routes.post('/prewarm', async (c) => {
  const slug = c.get('agentSlug' as never) as string
  const preferences = await (await agents.require(slug)).config.get('preferences')
  const settings = await getSettings()
  const selected = await resolveSelectionHierarchyFrom(
    settings,
    await storedSelection(preferences?.defaultModel, preferences?.defaultLlmProviderId, settings),
  )
  c.header('Cache-Control', 'no-store')
  return c.json(await connectionRuntime(selected, slug, settings))
})
export default routes
