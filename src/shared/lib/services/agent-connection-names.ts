import { eq, inArray } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { agentConnectedAccounts, agentRemoteMcps, connectedAccounts, remoteMcpServers } from '@shared/lib/db/schema'
import { getProviderDisplayName } from '@shared/lib/account-providers/service-catalog'
import { formatProviderName } from '@shared/lib/agent-integrations/presentation'
import { listAgentIntegrationsByAgents } from './agent-integration-service'

/** Names kept per agent, so an agent with many connections stays as short as the others. */
export const MAX_CONNECTION_NAMES = 12
const NAME_MAX_CHARS = 60

/**
 * The names of what each agent is connected to: its connected accounts (by
 * service, never the account itself), its remote MCP servers and its active
 * chat integrations. Agents with none are left out of the map.
 */
export async function listConnectionNamesByAgents(agentSlugs: string[]): Promise<Map<string, string[]>> {
  const names = new Map<string, string[]>()
  if (agentSlugs.length === 0) return names
  const [accounts, mcps, chatsByAgent] = await Promise.all([
    db
      .select({ agentSlug: agentConnectedAccounts.agentSlug, toolkitSlug: connectedAccounts.toolkitSlug })
      .from(agentConnectedAccounts)
      .innerJoin(connectedAccounts, eq(agentConnectedAccounts.connectedAccountId, connectedAccounts.id))
      .where(inArray(agentConnectedAccounts.agentSlug, agentSlugs))
      .orderBy(connectedAccounts.toolkitSlug),
    db
      .select({ agentSlug: agentRemoteMcps.agentSlug, name: remoteMcpServers.name })
      .from(agentRemoteMcps)
      .innerJoin(remoteMcpServers, eq(agentRemoteMcps.remoteMcpId, remoteMcpServers.id))
      .where(inArray(agentRemoteMcps.agentSlug, agentSlugs))
      .orderBy(remoteMcpServers.name),
    listAgentIntegrationsByAgents(agentSlugs),
  ])
  const add = (agentSlug: string, rawName: string) => {
    const name = rawName.trim().slice(0, NAME_MAX_CHARS)
    const list = names.get(agentSlug) ?? []
    if (!name || list.length >= MAX_CONNECTION_NAMES || list.includes(name)) return
    list.push(name)
    names.set(agentSlug, list)
  }
  for (const account of accounts) add(account.agentSlug, getProviderDisplayName(account.toolkitSlug))
  for (const mcp of mcps) add(mcp.agentSlug, mcp.name)
  for (const chats of chatsByAgent.values()) {
    for (const chat of chats) add(chat.agentSlug, formatProviderName(chat.provider))
  }
  return names
}
