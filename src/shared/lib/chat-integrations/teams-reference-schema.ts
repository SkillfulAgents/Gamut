import { z } from 'zod'
import { TEAMS_CHAT_SCOPES } from './teams-chat-scope'
import { teamsIdentitySchema } from './config-schema'

const id = z.string().min(1).max(2048)
export const installedTeamSchema = z.object({ id, serviceUrl: z.string().url(), name: z.string().optional() })
export const teamsInstallationDataSchema = teamsIdentitySchema.extend({ teams: z.array(installedTeamSchema) })
export const teamsReferenceSchema = teamsIdentitySchema.extend({
  scopeType: z.enum(TEAMS_CHAT_SCOPES), scopeId: id, conversationId: id, serviceUrl: z.string().url(),
  teamId: id.optional(), threadRoot: id.optional(), originatorId: z.string().uuid(), displayName: z.string().optional(),
  agentUserId: z.uuid().optional(), blueprintId: z.uuid().optional(),
})

export type InstalledTeam = z.infer<typeof installedTeamSchema>
export type TeamsReference = z.infer<typeof teamsReferenceSchema>

export function parseTeamsData<T>(schema: z.ZodType<T>, json: string): T {
  try { return schema.parse(JSON.parse(json)) }
  catch (cause) { throw new Error('Invalid stored Teams conversation data', { cause }) }
}
