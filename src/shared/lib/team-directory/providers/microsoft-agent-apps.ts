import { z } from 'zod'
import { DirectoryConnectError, ProvisioningCredentialsError, type AgentIdentityProvisioner, type AgentIdentityProvisioning } from '../types'
import { microsoftAppProvisioning as conventional } from './microsoft-provisioning'
import { microsoftProvisioningCredentialsSchema } from './microsoft-provisioning-schema'
import { configureFactory, factoryCredentialsSchema, factoryMode, factoryProvisioner } from './microsoft-factory'

const settings = z.object({
  mode: z.enum(['traditional', 'factory']),
  traditional: microsoftProvisioningCredentialsSchema.optional(),
  factory: factoryCredentialsSchema.optional(),
  catalogNeedsReconnect: z.literal(true).optional(),
}).refine(value => !!value[value.mode], 'The selected Microsoft provisioning mode is not configured.')
type Settings = z.infer<typeof settings>
// Accept directories connected before Agent Factory was introduced.
const credentials: z.ZodType<Settings> = z.union([settings, microsoftProvisioningCredentialsSchema.transform(traditional => ({ mode: 'traditional' as const, traditional }))])
const management = (record: Record<string, unknown>, fallback: Settings['mode']) =>
  z.enum(['traditional', 'factory']).optional().parse(record.kind) ?? fallback

function open(input: Settings): AgentIdentityProvisioner {
  const select = (mode: Settings['mode']) => {
    if (mode === 'factory' && input.factory) return factoryProvisioner(input.factory)
    if (mode === 'traditional' && input.traditional && !input.catalogNeedsReconnect) return conventional.open(input.traditional)
    throw new DirectoryConnectError('Reconnect the original Microsoft provisioning mode to manage this agent.')
  }
  const active = select(input.mode)
  return {
    ...active,
    createApp: args => select(management(args.operation?.record ?? {}, input.mode)).createApp(args),
    updateApp: (record, args) => select(management(record, input.mode)).updateApp(record, args),
    deleteApp: record => select(management(record, input.mode)).deleteApp(record),
    getPublicationStatus: record => select(management(record, input.mode)).getPublicationStatus?.(record) ?? Promise.resolve('published'),
    details: active.details ?? (async () => ({ mode: input.mode })),
  }
}

export const microsoftAgentApps: AgentIdentityProvisioning<Settings> = {
  integrationProvider: 'teams',
  managementAccess: 'owner',
  info: { ...conventional.info, modes: [
    { ...conventional.info, id: 'traditional', label: 'Teams app catalog', usesBrowser: true }, factoryMode,
  ] },
  credentialsSchema: credentials,
  async fromDirectory(input, directory) {
    if (!z.object({ mode: z.literal('factory') }).safeParse(input).success) throw new DirectoryConnectError('Sign in to authorize catalog publication.')
    return { mode: 'factory', factory: await configureFactory(input, directory) }
  },
  authorization: {
    authorize: (input, directory, redirect) => conventional.authorization!.authorize(input, directory, redirect),
    async complete(context, code, redirect) {
      return { mode: 'traditional', traditional: await conventional.authorization!.complete(context, code, redirect) }
    },
  },
  retainPrevious(incoming, previous) {
    return { ...previous, ...incoming, traditional: incoming.traditional ?? previous.traditional, factory: incoming.factory ?? previous.factory,
      catalogNeedsReconnect: incoming.traditional ? undefined : previous.catalogNeedsReconnect }
  },
  async verify(input, tenant) {
    if (input.mode === 'traditional' && input.traditional) {
      return { ...input, traditional: await conventional.verify(input.traditional, tenant) }
    }
    if (!input.factory || input.factory.tenantId !== tenant?.tenantId) throw new DirectoryConnectError('The blueprint belongs to a different directory.')
    return input
  },
  needsRotation(input, now) {
    return !!input.traditional && !input.catalogNeedsReconnect && !!conventional.needsRotation?.(input.traditional, now)
  },
  async rotate(input) {
    if (!input.traditional) return input
    try { return { ...input, traditional: await conventional.rotate!(input.traditional) } }
    catch (error) {
      if (input.mode !== 'factory' || !(error instanceof ProvisioningCredentialsError)) throw error
      return { ...input, catalogNeedsReconnect: true }
    }
  },
  open,
}
