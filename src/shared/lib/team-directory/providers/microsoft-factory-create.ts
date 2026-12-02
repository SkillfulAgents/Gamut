import { z } from 'zod'
import { factoryIdentitySchema, type FactoryIdentity } from '../../chat-integrations/teams-factory-schema'
import { DirectoryConnectError, type ProvisionedAppRecord } from '../types'
import { MicrosoftHttpError, microsoftRequest } from './microsoft-api'

const graph = 'https://graph.microsoft.com'
const provisioning = '/beta/aiTeammateManagement'
const code = z.string().regex(/^[\w.-]{1,120}$/)
const failure = z.object({ error: z.object({ code, message: z.string().optional() }) })
const id = z.uuid().toLowerCase()
const graphUser = z.object({ id, userPrincipalName: z.email(), identityParentId: id })
const graphIdentity = z.object({ id, appId: id, agentIdentityBlueprintId: id })

export const factorySetupSchema = z.object({
  tenantId: id, blueprintId: id, sponsorId: id,
  domain: z.hostname().toLowerCase(), usageLocation: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/),
})
export type FactorySetup = z.infer<typeof factorySetupSchema>

export const factoryCheckpointSchema = factorySetupSchema.extend({
  kind: z.literal('factory'), upn: z.email(), displayName: z.string().min(1).max(256),
  stage: z.enum(['submitting', 'rejected', 'polling', 'resolving', 'failed', 'created']),
  operationPath: z.string().optional(), nextPollAt: z.number().optional(), errorCode: code.optional(),
  identity: factoryIdentitySchema.optional(),
})
type Checkpoint = z.infer<typeof factoryCheckpointSchema>

interface Journal {
  id: string
  record: ProvisionedAppRecord
  save(record: ProvisionedAppRecord): Promise<void>
}

/** Location can be absolute or relative. Only a Graph lifecycle operation receives our bearer token. */
export function factoryOperationPath(location: string | null) {
  const url = location && URL.parse(location, graph)
  if (!url || url.origin !== graph || url.username || url.password || url.search || url.hash ||
    !/^\/beta\/aiTeammateManagement\/lifecycleOperations(?:\('[\w.-]+'\)|\/[\w.-]+)$/.test(url.pathname)) {
    throw new DirectoryConnectError('Microsoft accepted the request without a usable lifecycle operation URL. Retry to look up the original agent.')
  }
  return url.pathname
}

function nextPoll(response: Response, fallback: number) {
  const header = response.headers.get('Retry-After')
  if (header && /^\d+$/.test(header)) return Date.now() + Number(header) * 1000
  if (header && Number.isFinite(Date.parse(header))) return Date.parse(header)
  return Date.now() + fallback
}

async function readFailure(response: Response) {
  return failure.safeParse(await response.json().catch(() => null)).data?.error ?? { code: 'unknown_error' }
}

async function findAgent(token: string, record: Checkpoint): Promise<FactoryIdentity | undefined> {
  try {
    const user = graphUser.parse(await microsoftRequest('graph', token,
      '/users/microsoft.graph.agentUser/' + encodeURIComponent(record.upn) + '?$select=id,userPrincipalName,identityParentId'))
    const identity = graphIdentity.parse(await microsoftRequest('graph', token,
      '/servicePrincipals/' + user.identityParentId + '/microsoft.graph.agentIdentity?$select=id,appId,agentIdentityBlueprintId'))
    if (user.userPrincipalName.toLowerCase() !== record.upn || identity.agentIdentityBlueprintId !== record.blueprintId || identity.id !== user.identityParentId) {
      throw new DirectoryConnectError('Microsoft returned an agent attached to a different blueprint. Check the agent in the Microsoft 365 admin center.')
    }
    return factoryIdentitySchema.parse({ tenantId: record.tenantId, blueprintId: record.blueprintId, agentUserId: user.id, agentClientId: identity.appId, agentPrincipalId: identity.id })
  } catch (error) {
    if (error instanceof MicrosoftHttpError && error.status === 404) return undefined
    throw error
  }
}

/** The host holds an exclusive operation claim. Preserve the remote operation before polling or resolving its user. */
export async function createFactoryAgent(setup: FactorySetup, name: string, token: string, journal: Journal): Promise<Checkpoint & { identity: FactoryIdentity }> {
  const existing = Object.keys(journal.record).length ? factoryCheckpointSchema.parse(journal.record) : undefined
  const upn = 'gamut-' + z.uuid().parse(journal.id).replaceAll('-', '') + '-agent@' + setup.domain
  let record = existing ?? factoryCheckpointSchema.parse({ ...setup, kind: 'factory', upn, displayName: name, stage: 'submitting' })
  if (record.tenantId !== setup.tenantId || record.blueprintId !== setup.blueprintId) {
    throw new DirectoryConnectError('Resume this provisioning operation with its original tenant and blueprint.')
  }
  const save = async (patch: Partial<Checkpoint>) => {
    record = factoryCheckpointSchema.parse({ ...record, ...patch })
    await journal.save(record)
  }
  if (record.stage === 'created' && record.identity) return { ...record, identity: record.identity }
  if (!existing || record.stage === 'rejected') {
    if ((record.nextPollAt ?? 0) > Date.now()) throw new DirectoryConnectError('Microsoft is throttling Agent Factory requests. Retry this operation after ' + new Date(record.nextPollAt!).toISOString() + '.')
    await save({ stage: 'submitting', errorCode: undefined, nextPollAt: undefined })
    const response = await fetch(graph + provisioning + '/aiTeammates', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentIdentityBlueprintId: record.blueprintId, displayName: record.displayName, upn: record.upn,
        sponsorUserIds: [record.sponsorId], usageLocation: record.usageLocation }),
    })
    if (response.status !== 202) {
      const { code: errorCode, message } = await readFailure(response)
      // Only a definitive input/auth rejection is safe to submit again. A timeout or conflict may have created it.
      if (response.status === 429) await save({ stage: 'rejected', errorCode, nextPollAt: nextPoll(response, 1_000) })
      else if ([400, 401, 403, 404, 412, 422].includes(response.status)) await save({ stage: 'rejected', errorCode })
      if (response.status === 403 && message === `Agent blueprint '${record.blueprintId}' configuration not found.`) {
        const requestId = z.uuid().safeParse(response.headers.get('request-id'))
        const reference = requestId.success ? ' Microsoft support can trace request ' + requestId.data + '.' : ''
        throw new DirectoryConnectError('Microsoft Graph could not find the provisioning configuration for this blueprint. Open the factory in Microsoft 365 admin center and check that it is activated for the signed-in creator. If activation is recent, allow time for it to take effect, then retry this same operation. If it persists, confirm that the tenant supports in-product provisioning through Microsoft Graph.' + reference)
      }
      throw new DirectoryConnectError('Microsoft could not accept this Agent Factory request (HTTP ' + response.status + ', ' + errorCode + '). Check preview eligibility, activation and provisioning permissions.')
    }
    const operationPath = factoryOperationPath(response.headers.get('Location'))
    await save({ stage: 'polling', operationPath, nextPollAt: nextPoll(response, 1_000) })
    await response.body?.cancel()
  }
  const deadline = Date.now() + 25_000
  for (let attempt = 0; record.stage === 'polling'; attempt++) {
    const wait = Math.max(0, (record.nextPollAt ?? 0) - Date.now())
    if (Date.now() + wait >= deadline || attempt >= 8) {
      throw new DirectoryConnectError('Microsoft is still provisioning the agent. Retry to check this same operation.')
    }
    if (wait) await new Promise<void>(resolve => setTimeout(resolve, wait))
    const response = await fetch(graph + factoryOperationPath(record.operationPath ?? null), {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 429 || response.status === 503 || response.status === 202) {
      await response.body?.cancel()
      await save({ nextPollAt: nextPoll(response, 1000 * 2 ** Math.min(attempt, 3)) })
      continue
    }
    if (!response.ok) throw new MicrosoftHttpError(response.status, (await readFailure(response)).code)
    const operation = z.object({ status: z.string().toLowerCase(), error: z.object({ code }).nullish() }).parse(await response.json())
    switch (operation.status) {
      case 'succeeded':
      case 'completed': await save({ stage: 'resolving' }); break
      case 'failed':
      case 'canceled':
      case 'cancelled': await save({ stage: 'failed', errorCode: operation.error?.code ?? operation.status }); break
      case 'running':
      case 'notstarted':
      case 'inprogress': await save({ nextPollAt: nextPoll(response, 1000 * 2 ** Math.min(attempt, 3)) }); break
      default: throw new DirectoryConnectError('Microsoft returned an unrecognized lifecycle state. The provisioning operation has been retained.')
    }
  }
  if (record.stage === 'failed') throw new DirectoryConnectError('Microsoft could not provision this agent (' + record.errorCode + '). Check the lifecycle operation in the Microsoft 365 admin center.')
  const identity = await findAgent(token, record)
  if (!identity) {
    if (record.stage === 'submitting') {
      throw new DirectoryConnectError(`Microsoft has not confirmed whether it received the request for ${record.upn}. Ask a Microsoft 365 admin to check this user principal name under Agents. If the instance is provisioning, retry here when it is ready. If the admin cannot find it, contact Microsoft support with this UPN and Gamut operation ${journal.id} to confirm the request outcome before creating another instance.`)
    }
    throw new DirectoryConnectError(`Microsoft completed the operation, but ${record.upn} is not visible in the directory yet. Retry to look up that same agent.`)
  }
  await save({ stage: 'created', identity })
  return { ...record, identity }
}
