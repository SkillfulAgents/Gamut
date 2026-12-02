import { z } from 'zod'
import { teamsIdentitySchema } from '@shared/lib/chat-integrations/config-schema'

const resources = { graph: 'https://graph.microsoft.com', arm: 'https://management.azure.com' } as const
type Resource = keyof typeof resources

export const microsoftCredentialsSchema = z.object({
  tenantId: teamsIdentitySchema.shape.tenantId,
  clientId: teamsIdentitySchema.shape.appId,
  clientSecret: z.string().trim().min(1),
})
export type MicrosoftCredentials = z.infer<typeof microsoftCredentialsSchema>

const errorCode = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/)
const apiError = z.object({ error: z.union([errorCode, z.object({ code: errorCode })]) })
export class MicrosoftHttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`Microsoft returned HTTP ${status} (${code}).`)
    this.name = 'MicrosoftHttpError'
  }
}

async function microsoftError(response: Response): Promise<MicrosoftHttpError> {
  const parsed = apiError.safeParse(await response.json().catch(() => null))
  const error = parsed.success ? parsed.data.error : 'unknown_error'
  return new MicrosoftHttpError(response.status, typeof error === 'string' ? error : error.code)
}

export async function microsoftTokenRequest(tenantId: string, body: URLSearchParams): Promise<unknown> {
  const tenant = microsoftCredentialsSchema.shape.tenantId.parse(tenantId)
  const response = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), body,
  })
  if (!response.ok) throw await microsoftError(response)
  return response.json()
}

export async function microsoftClientToken(credentials: MicrosoftCredentials, resource: Resource = 'graph'): Promise<string> {
  const { tenantId, clientId, clientSecret } = microsoftCredentialsSchema.parse(credentials)
  const result = await microsoftTokenRequest(tenantId, new URLSearchParams({
    grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: `${resources[resource]}/.default`,
  }))
  return z.object({ access_token: z.string().min(1) }).parse(result).access_token
}

/** Only known Microsoft origins receive a bearer token. Pagination links are reduced to paths by their caller. */
export async function microsoftRequest(resource: Resource, token: string, path: string, init: RequestInit = {}): Promise<unknown> {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new Error('Expected a Microsoft API resource path.')
  const url = resources[resource] + (resource === 'graph' ? '/v1.0' : '') + path
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(30_000), redirect: 'error' })
    if ((!init.method || init.method === 'GET') && attempt < 3 && (response.status === 429 || response.status === 503)) {
      const seconds = Number(response.headers.get('retry-after') ?? 1)
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 30) {
        await response.body?.cancel()
        await new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000))
        continue
      }
    }
    if (!response.ok) throw await microsoftError(response)
    const body = await response.text()
    if (!body) return null
    try {
      return JSON.parse(body) as unknown
    } catch {
      throw new Error('Microsoft returned an invalid JSON response.')
    }
  }
}
