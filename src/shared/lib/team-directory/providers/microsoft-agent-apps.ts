import { z } from 'zod'
import { DirectoryConnectError, ProvisioningCredentialsError, type AgentIdentityProvisioner, type AgentIdentityProvisioning } from '../types'
import { microsoftAppProvisioning as conventional } from './microsoft-provisioning'
import { microsoftProvisioningCredentialsSchema } from './microsoft-provisioning-schema'
import { factoryAuthorization, factoryCredentialsSchema, factoryMode, factoryProvisioner, renewFactory } from './microsoft-factory'

const settings = z.object({
  mode: z.enum(['traditional', 'factory']),
  traditional: microsoftProvisioningCredentialsSchema.optional(),
  factory: factoryCredentialsSchema.optional(),
  catalogNeedsReconnect: z.literal(true).optional(),
  factoryNeedsReconnect: z.literal(true).optional(),
}).refine(value => !!value[value.mode], 'The selected Microsoft provisioning mode is not configured.')
type Settings = z.infer<typeof settings>
// Accept directories connected before Agent Factory was introduced.
const credentials: z.ZodType<Settings> = z.union([settings, microsoftProvisioningCredentialsSchema.transform(traditional => ({ mode: 'traditional' as const, traditional }))])
const management = (record: Record<string, unknown>, fallback: Settings['mode']) =>
  z.enum(['traditional', 'factory']).optional().parse(record.kind) ?? fallback

function open(input: Settings): AgentIdentityProvisioner {
  const select = (mode: Settings['mode']) => {
    if (mode === 'factory' && input.factory && !input.factoryNeedsReconnect) return factoryProvisioner(input.factory)
    if (mode === 'traditional' && input.traditional && !input.catalogNeedsReconnect) return conventional.open(input.traditional)
    throw new DirectoryConnectError('Reconnect the original Microsoft provisioning mode to manage this agent.')
  }
  const active = select(input.mode)
  return {
    ...active,
    createApp: args => select(management(args.operation?.record ?? {}, input.mode)).createApp(args),
    updateApp: (record, args) => select(management(record, input.mode)).updateApp(record, args),
    deleteApp: (record, lastKnown) => select(management(record, input.mode)).deleteApp(record, lastKnown),
    getPublicationStatus: (record, lastKnown) => select(management(record, input.mode)).getPublicationStatus?.(record, lastKnown) ?? Promise.resolve('published'),
    details: active.details ?? (async () => ({ mode: input.mode })),
  }
}

export const microsoftAgentApps: AgentIdentityProvisioning<Settings> = {
  integrationProvider: 'teams',
  managementAccess: 'owner',
  info: { ...conventional.info, modes: [
    { ...conventional.info, id: 'traditional', label: 'Teams app catalog' }, factoryMode,
  ] },
  credentialsSchema: credentials,
  authorization: {
    authorize(input, directory, redirect) {
      const factory = z.object({ mode: z.literal('factory') }).safeParse(input).success
      return (factory ? factoryAuthorization : conventional.authorization!).authorize(input, directory, redirect)
    },
    async complete(context, code, redirect) {
      if (z.object({ mode: z.literal('factory') }).safeParse(context).success) {
        return { mode: 'factory', factory: await factoryAuthorization.complete(context, code, redirect) }
      }
      return { mode: 'traditional', traditional: await conventional.authorization!.complete(context, code, redirect) }
    },
  },
  retainPrevious(incoming, previous) {
    return { ...previous, ...incoming, traditional: incoming.traditional ?? previous.traditional, factory: incoming.factory ?? previous.factory,
      catalogNeedsReconnect: incoming.traditional ? undefined : previous.catalogNeedsReconnect,
      factoryNeedsReconnect: incoming.factory ? undefined : previous.factoryNeedsReconnect }
  },
  async verify(input, tenant) {
    if (input.mode === 'traditional' && input.traditional) {
      return { ...input, traditional: await conventional.verify(input.traditional, tenant) }
    }
    if (!input.factory || input.factory.tenantId !== tenant?.tenantId) throw new DirectoryConnectError('The blueprint belongs to a different directory.')
    return input
  },
  needsRotation(input, now) {
    return (!!input.traditional && !input.catalogNeedsReconnect && !!conventional.needsRotation?.(input.traditional, now)) ||
      (!!input.factory && !input.factoryNeedsReconnect && input.factory.expiresAt <= now + 5 * 60_000)
  },
  async rotate(input) {
    const renewed = { ...input }
    if (input.factory && !input.factoryNeedsReconnect) {
      try { renewed.factory = await renewFactory(input.factory) }
      catch (error) {
        if (input.mode === 'factory' || !(error instanceof ProvisioningCredentialsError)) throw error
        renewed.factoryNeedsReconnect = true
      }
    }
    if (input.traditional && !input.catalogNeedsReconnect) {
      try { renewed.traditional = await conventional.rotate!(input.traditional) }
      catch (error) {
        if (input.mode === 'traditional' || !(error instanceof ProvisioningCredentialsError)) throw error
        renewed.catalogNeedsReconnect = true
      }
    }
    return renewed
  },
  open,
}
