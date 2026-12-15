/**
 * The two database-facing halves of the provider data retention rules
 * (`rules.ts`), kept apart from the rules so the renderer can import those:
 * - the proxy notes on a session that it read data from an account of a
 *   toolkit with a rule (`recordProviderDataRead`), in the session's own
 *   metadata in the session index, where `starred` lives too;
 * - the auto-delete sweep asks which of those accounts are still connected
 *   to Gamut (`listConnectedProviderDataAccountIds`), to tell a session whose
 *   account is still connected (the long rule) from one whose account has
 *   been disconnected (the after-disconnect rule). Asking at sweep time means
 *   there is nothing to record when a disconnect happens.
 */
import { inArray } from 'drizzle-orm'
import { agents } from '@shared/lib/agent-actor'
import { db } from '@shared/lib/db'
import { connectedAccounts } from '@shared/lib/db/schema'
import { captureException } from '@shared/lib/error-reporting'
import { PROVIDER_DATA_RETENTION_TOOLKITS, providerDataRetentionRule } from './rules'

const SERVICE = 'provider-data-retention'

/**
 * A proxied call from `sessionId` got data back from `accountId`. Notes it on
 * the session when the toolkit has a rule; one index read per such call, and
 * a write only the first time per account. Never throws: the call it follows
 * has already succeeded, and a failure is reported instead.
 */
export async function recordProviderDataRead(
  agentSlug: string,
  sessionId: string,
  toolkitSlug: string,
  accountId: string,
): Promise<void> {
  if (!providerDataRetentionRule(toolkitSlug)) return
  try {
    await (await agents.require(agentSlug)).sessions.recordProviderData(sessionId, toolkitSlug, accountId)
  } catch (error) {
    captureException(error, { tags: { service: SERVICE, op: 'record-read' }, extra: { toolkitSlug } })
  }
}

/**
 * The ids of the accounts of rule-bound toolkits that are connected to Gamut
 * now, whatever their status and whichever agents may use them.
 *
 * "Disconnected" means the account row is gone: a person deleted the
 * account, or its owner was removed (the row cascades). That is the user
 * taking Gamut's authorization away, which is what the after-disconnect rule
 * answers. Turning one agent's access off revokes nothing (the account is
 * still connected and Gamut can still fetch with it), and an account the
 * provider reports as revoked or expired is still a row here: the long rule
 * already bounds the data read with it.
 */
export async function listConnectedProviderDataAccountIds(): Promise<Set<string>> {
  const rows = await db
    .select({ accountId: connectedAccounts.id })
    .from(connectedAccounts)
    .where(inArray(connectedAccounts.toolkitSlug, [...PROVIDER_DATA_RETENTION_TOOLKITS]))
    .all()
  return new Set(rows.map((row) => row.accountId))
}
