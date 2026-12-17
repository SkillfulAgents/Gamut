import type { AppSettings } from '../config/settings'
import type { ModelSwitch } from '../types/agent'
import { connectionCatalogFrom, getConnection, providerForConnection, type ConnectionRow } from './connections'
import type { AgentRequest, BaseLlmProvider } from './base-llm-provider'
import { requiresPaidConsent } from './model-priority'

type Session = {
  row: ConnectionRow
  provider: BaseLlmProvider
  settings: AppSettings
  switches?: ModelSwitch[]
}

async function candidate(id: string, model: string, session: Session, consent: readonly string[]) {
  const row = await getConnection(id)
  if (!row || (row.userId !== null && row.userId !== session.row.userId)) return null
  if (requiresPaidConsent(row.provider) && !consent.includes(id)) return null
  const catalog = connectionCatalogFrom(row, session.settings)
  if (!catalog.some(item => item.id === model)) return null
  const provider = providerForConnection(row)
  if (!provider.apiKeyStatusFrom(session.settings).isConfigured) return null
  const limits = await provider.getModelAvailability(catalog, { settings: session.settings })
  if (limits?.unavailable.some(item => item.modelId === model)) return null
  return { row, provider }
}

export async function routeMessages(session: Session, input: AgentRequest, switched: (value: ModelSwitch, provider: BaseLlmProvider) => Promise<void>) {
  const primary = session.row.id
  const routes = session.settings.modelRoutes?.filter(item =>
    item.userId === session.row.userId && item.connections[0] === primary && item.connections.length > 1)
  if (!session.switches || (!routes?.length && !session.switches.some(item => item.primary === primary))) {
    return session.provider.sendAgentMessages(input)
  }
  // Each account needs a fresh body because forwarding consumes the request stream.
  const body = await input.request.text()
  let model: string
  try {
    const parsed = JSON.parse(body)
    if (typeof parsed?.model !== 'string' || !Array.isArray(parsed.messages)) return new Response(null, { status: 400 })
    model = parsed.model
  } catch {
    return new Response(null, { status: 400 })
  }
  const route = routes?.find(item => item.model === model)
  const active = session.switches?.find(item => item.primary === primary && item.model === model)?.active ?? primary
  const eligible = route && connectionCatalogFrom(session.row, session.settings).some(m => m.id === model)
  const ids = eligible ? route.connections : [primary]
  const start = Math.max(0, ids.indexOf(active))
  let previous: Response | undefined
  let from: string | undefined
  for (let step = 0; step < ids.length; step++) {
    input.request.signal.throwIfAborted()
    const id = ids[(start + step) % ids.length]
    const target = id === primary ? session : await candidate(id, model, session, route?.paidFallbackIds ?? [])
    if (!target) continue
    await previous?.body?.cancel()
    let originalError: unknown
    const request = new Request(input.request, { body })
    const response = await target.provider.sendAgentMessages({ ...input, request, connectionId: id, onQuota: error => { originalError = error } })
    if (input.countTokens) return response
    if (response.ok && id !== active) {
      const notice = from
        ? `Switched from ${from} to ${target.row.name} for ${model} because the previous account ran out of quota.`
        : `Now using ${target.row.name} for ${model}. The previous account is unavailable.`
      await switched({ primary, model, active: id, notice }, target.provider)
    }
    if (response.status !== 429 || step + 1 === ids.length) return response
    const error = originalError ?? await response.clone().json().catch(() => null)
    if (!target.provider.isQuotaExhausted(error)) return response
    from = target.row.name
    previous = response
  }
  return previous ?? Response.json({ error: { type: 'api_error', message: 'No available account for this model.' } }, { status: 400 })
}
