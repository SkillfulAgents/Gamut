import { CredentialRefreshError } from './credential-refresh-error'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { subagentModelCatalogSchema, modelContextWindowsSchema } from './subagent-model-catalog-schema'

export const connectionRuntimeSchema = z.object({
  llmProviderId: z.string().min(1),
  generation: z.number().int(),
  provider: z.string(),
  model: z.string(),
  browserModel: z.string(),
  dashboardBuilderModel: z.string(),
  modelPromptHints: z.array(z.string()),
  subagentModels: subagentModelCatalogSchema,
  modelContextWindows: modelContextWindowsSchema,
  env: z.record(z.string(), z.string()),
  hostProxy: z.literal(true).optional(),
  accountId: z.string().optional(),
})
export type ConnectionRuntime = z.infer<typeof connectionRuntimeSchema>

export function runtimeFingerprint(runtime: ConnectionRuntime): string {
  return createHash('sha256').update(JSON.stringify(runtime)).digest('hex')
}

// A warm process must match the connection and generation.
const runtimes = new Map<string, ConnectionRuntime>()
export function rememberConnectionRuntime(runtime: ConnectionRuntime): void {
  const fingerprint = runtimeFingerprint(runtime)
  for (const [key, cached] of runtimes) {
    if (
      cached.llmProviderId === runtime.llmProviderId &&
      (cached.generation !== runtime.generation ||
        JSON.stringify(cached.env) !== JSON.stringify(runtime.env) || cached.hostProxy !== runtime.hostProxy)
    )
      runtimes.delete(key)
  }
  runtimes.set(fingerprint, runtime)
  if (runtimes.size > 32) runtimes.delete(runtimes.keys().next().value!)
}
export function cachedConnectionRuntime(
  id: string | undefined,
  generation?: number,
  model?: string,
  fingerprint?: string
): ConnectionRuntime | undefined {
  const runtime = fingerprint ? runtimes.get(fingerprint) : undefined
  return runtime?.llmProviderId === id &&
    runtime?.generation === generation &&
    runtime?.model === model
    ? runtime
    : undefined
}
export async function resolveSessionRuntime(sessionId: string, credentialRequest?: { llmProviderId: string; rejectedGeneration?: number }): Promise<ConnectionRuntime> {
  return requestRuntime('resolve', { sessionId, ...credentialRequest })
}

export async function resolvePrewarmRuntime(): Promise<ConnectionRuntime> {
  return requestRuntime('prewarm', {})
}

export async function bindLaunch(launch: string, sessionId: string): Promise<void> {
  await postRuntime('bind', { launch, sessionId })
}

async function postRuntime(path: string, body: object): Promise<Response> {
  const base = process.env.SUPERAGENT_HOST_API_URL
  const token = process.env.PROXY_TOKEN
  if (!base || !token) throw new Error('Host credential service is not configured')
  const response = await fetch(`${base.replace(/\/$/, '')}/llm-runtime/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(75_000),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { code?: string } | null
    if (error?.code === 'provider_reconnect_required') throw new CredentialRefreshError(401)
    if (error?.code === 'provider_refresh_unavailable') throw new CredentialRefreshError(503)
    throw new Error(`Cannot resolve LLM provider (${response.status})`)
  }
  return response
}

async function requestRuntime(path: string, body: object): Promise<ConnectionRuntime> {
  const response = await postRuntime(path, body)
  const runtime = connectionRuntimeSchema.parse(await response.json())
  rememberConnectionRuntime(runtime)
  return runtime
}

export function withoutProviderCredentials<T extends string | undefined>(
  env: Record<string, T>
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/^(ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)$|AWS_BEARER_TOKEN_BEDROCK$)/.test(
          key
        )
    )
  )
}
