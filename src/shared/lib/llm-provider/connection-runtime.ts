import { effectiveCatalogFrom, getModelContextWindowMap } from './model-catalog'
import { activeLlmProviderFrom } from './index'
import { LlmProviderNotFoundError } from '../agent-runtime-errors/llm-provider-not-found/llm-provider-not-found-error'
import { getContainerModelPromptHints } from '../container/resolve-model'
import { parseConnectionJson } from './connection-schema'
import { getSettings, type AppSettings, type ModelSettings } from '../config/settings'
import { getRequestUserId } from '../platform-attribution/request-context'
import { clampEffortForDisplay, clampSpeedForDisplay, resolveRuntimeInherit } from '../container/runtime-options'
import type { AgentPreferences } from '../types/agent-preferences'
import { getSubagentModelCatalog } from '../container/subagent-model-catalog'
import { connectionConfigSchema, resolveSelection } from './connection-schema'
import {
  storedSelection,
  resolveSelectionHierarchyFrom,
  connectionCatalogFrom,
  getConnection,
  canSelectConnection,
  type ResolvedConnection,
} from './connections'

export async function resolveConnectionRuntimeInherit(
  surface: {
    model?: string | null
    llmProviderId?: string | null
    effort?: unknown
    speed?: unknown
  },
  agent: Partial<AgentPreferences> | null | undefined,
  models: ModelSettings,
  /** The operation's settings, when the caller already read them. */
  settings?: AppSettings,
) {
  const knobs = resolveRuntimeInherit(surface, agent, models)
  const current = settings ?? await getSettings()
  if (!current.llmDefault) return knobs
  const resolved = await resolveSelectionHierarchyFrom(
    current,
    await storedSelection(surface.model, surface.llmProviderId, current),
    await storedSelection(agent?.defaultModel, agent?.defaultLlmProviderId, current)
  )
  if (resolved.viaAuto) {
    const model = connectionCatalogFrom(resolved.connection, current).find(m => m.id === resolved.wireModel)
    if (knobs.effort) knobs.effort = clampEffortForDisplay(knobs.effort, model?.supportedEfforts)
    if (knobs.speed) knobs.speed = clampSpeedForDisplay(knobs.speed, model)
  }
  return { ...knobs, model: resolved.model, llmProviderId: resolved.llmProviderId, wireModel: resolved.wireModel,
    // What the catalog needs, never the row: its config holds the connection's credentials.
    connection: { provider: resolved.connection.provider, modelOverrides: resolved.connection.modelOverrides } }
}

async function agentModelSelection(agent: Partial<AgentPreferences> | null | undefined, settings: AppSettings) {
  return resolveSelectionHierarchyFrom(
    settings,
    await storedSelection(agent?.defaultModel, agent?.defaultLlmProviderId, settings)
  )
}

/**
 * The connection an agent's named models bind to: its saved default's, or the
 * app default's when the saved default model cannot run.
 */
export async function agentModelConnection(agent: Partial<AgentPreferences> | null | undefined, settings: AppSettings) {
  return (await agentModelSelection(agent, settings)).connection
}

/** The account and plan used for an explicit model, with suggestions for a rejected pick. */
export async function agentModelOptions(agent: Partial<AgentPreferences> | null | undefined, settings: AppSettings) {
  // Before connections are configured, names still resolve against the active provider.
  const selection = settings.llmDefault ? await agentModelSelection(agent, settings) : undefined
  const provider = selection?.provider ?? activeLlmProviderFrom(settings)
  const catalog = selection ? connectionCatalogFrom(selection.connection, settings) : effectiveCatalogFrom(provider.id, settings)
  const id = selection?.llmProviderId ?? provider.id
  // Resolve against the full catalog first. A locked id must not turn into a different model's alias.
  const resolve = (model: string) => resolveSelection({ llmProviderId: id, model }, [{ id, catalog }])?.wireModel
  const availability = await provider.getModelAvailability(catalog, { settings })
  const unavailable = new Set(availability?.unavailable.map(entry => entry.modelId))

  function retryHint() {
    const choices = catalog.filter(m => !unavailable.has(m.id)).map(m => {
      const alias = m.isLatest && m.family
      return alias && alias !== m.id && resolve(alias) === m.id ? `${m.id} (alias "${alias}")` : m.id
    })
    if (!choices.length) return 'No models are available on this account. Check the model account and plan in Settings.'
    return `Available models are ${choices.join(', ')}. Leave out model to use the agent's default.`
  }

  return { llmProviderId: selection?.llmProviderId, resolve, unavailable, retryHint }
}

/**
 * Bind a model an agent names for an automation or new session. Save the
 * original name so a family alias keeps following the family's latest model.
 * Reject unknown or plan-blocked picks before a run can fall back to a default.
 */
export async function bindAgentModelChoice(
  model: string | undefined,
  agent: Partial<AgentPreferences> | null | undefined,
  /** The operation's settings, when the caller already read them. */
  settings?: AppSettings,
): Promise<{ model?: string; llmProviderId?: string }> {
  if (model === undefined) return {}
  const { llmProviderId, resolve, unavailable, retryHint } = await agentModelOptions(agent, settings ?? await getSettings())
  const wireModel = resolve(model)
  if (!wireModel) throw new Error(`Unknown model "${model}". ${retryHint()}`)
  if (unavailable.has(wireModel)) throw new Error(`Model "${model}" is unavailable on this plan. ${retryHint()}`)
  return llmProviderId ? { model, llmProviderId } : { model }
}

/** Enforce selection access only for an explicit new binding. An attached
 * personal connection can be continued by every existing session collaborator.
 */
/**
 * A session send's provider check, made before the session's stored binding
 * is known: whether the caller may bind `llmProviderId` only because the
 * session already holds it (another member's personal connection). The
 * delivery then refuses it unless the session still does. Throws when the
 * connection does not exist.
 */
export async function connectionNeedsAttachment(llmProviderId: string | null | undefined): Promise<boolean> {
  if (!llmProviderId) return false
  const row = await getConnection(llmProviderId)
  if (!row) throw new LlmProviderNotFoundError()
  return !canSelectConnection(row, { userId: getRequestUserId() ?? null, admin: false })
}

export async function assertConnectionSelectionAccess(
  llmProviderId: string | null | undefined,
  currentId?: string | null
) {
  if (!llmProviderId) return
  const row = await getConnection(llmProviderId)
  if (!row) throw new LlmProviderNotFoundError()
  if (
    !canSelectConnection(
      row,
      { userId: getRequestUserId() ?? null, admin: false },
      currentId ?? undefined
    )
  ) {
    throw new LlmProviderNotFoundError()
  }
}

// Clear the complete provider auth namespace before applying a selection, so
// switching to direct Anthropic cannot retain a prior endpoint or AWS mode.
export const LLM_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'ENABLE_TOOL_SEARCH',
] as const

/**
 * The runtime a session on `resolved` gets. `settings`: the global settings
 * the operation (one send, one session start, one credential request) already
 * read; read here when absent. Never pass settings from an earlier operation.
 */
export async function connectionRuntime(resolved: ResolvedConnection, agentId: string, given?: AppSettings) {
  const { connection, provider, wireModel } = resolved
  const settings = given ?? await getSettings()
  const catalog = connectionCatalogFrom(connection, settings)
  // Models the provider says cannot run now (e.g. the plan excludes them) count
  // as unset: a helper model falls back to the main one, and subagents are not offered them.
  const availability = await provider.getModelAvailability(catalog, { settings })
  const unavailable = new Set(availability?.unavailable.map(entry => entry.modelId))
  const runnableCatalog = catalog.filter(model => !unavailable.has(model.id))
  const modelChoices = [{ id: connection.id, catalog: runnableCatalog }]
  const helperModel = (name: string | null) =>
    resolveSelection(name ? { llmProviderId: connection.id, model: name } : null, modelChoices)?.wireModel ?? wireModel
  const env = Object.fromEntries(LLM_ENV_KEYS.map((key) => [key, '']))
  for (const [key, value] of Object.entries(await provider.getContainerEnvVars({ id: agentId }, settings))) {
    if (value !== undefined) env[key] = value
  }
  const runtimeEnv = parseConnectionJson(connectionConfigSchema, connection.config).runtimeEnv
  Object.assign(env, runtimeEnv)
  // SDK background calls, including WebFetch extraction, use the chat connection's endpoint.
  if (!env.ANTHROPIC_DEFAULT_HAIKU_MODEL && !env.ANTHROPIC_SMALL_FAST_MODEL) {
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = helperModel(provider.getDefaultModel('summarizer'))
  }
  env.ENABLE_TOOL_SEARCH =
    settings.enableToolSearch === false ? 'false' : (runtimeEnv.ENABLE_TOOL_SEARCH ?? await provider.toolSearchEnv(wireModel))
  const configuredProxy = await provider.getContainerProxyConfig()
  // Static keys rotate with the connection row. Refreshable credentials carry
  // their own generation, which may be newer than this connection snapshot.
  const proxy = configuredProxy && configuredProxy.credential.expiresAt === undefined
    ? { ...configuredProxy, credential: { ...configuredProxy.credential, generation: connection.generation } }
    : configuredProxy
  return {
    ...(proxy ? { proxy } : {}),
    llmProviderId: connection.id,
    generation: connection.generation,
    provider: provider.id,
    model: wireModel,
    browserModel: helperModel(connection.browserModel),
    dashboardBuilderModel: helperModel(connection.dashboardModel),
    modelPromptHints: [...getContainerModelPromptHints(wireModel, catalog), ...(provider.mediaPrompt ? [provider.mediaPrompt] : [])],
    subagentModels: getSubagentModelCatalog(runnableCatalog),
    modelContextWindows: getModelContextWindowMap(catalog),
    env,
  }
}
export type ConnectionRuntime = Awaited<ReturnType<typeof connectionRuntime>>

export function credentialSource(provider: string | undefined): string {
  if (!provider) return 'unknown'
  return provider === 'platform' ? 'platform' : `byo:${provider}`
}
