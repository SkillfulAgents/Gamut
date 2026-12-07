/**
 * Providers whose API terms limit how long the data an agent reads through
 * them may be kept. A session that read such data (the proxy notes it in the
 * session's metadata, `providerData`) is held to the rule by the session
 * auto-delete sweep (`scheduler/session-auto-delete-monitor.ts`); the
 * agent's other sessions keep the normal auto-delete.
 *
 * Pure data and arithmetic, with no database access, so the renderer can
 * import it for the hints next to the auto-delete setting and the disconnect
 * confirmations.
 */

export interface ProviderDataRetentionRule {
  /** Name shown to people, e.g. in the auto-delete hint. */
  readonly displayName: string
  /**
   * A session that read this toolkit's data is deleted after at most this
   * many days without activity while an account it read from is still
   * connected to Gamut: the configured auto-delete applies when shorter, and
   * "Never" (or no setting) becomes this.
   */
  readonly maxInactiveDays: number
  /**
   * Once every account it read from has been disconnected from Gamut (the
   * account deleted, or its owner removed), after this many. Turning an
   * agent's access to the account off is not a disconnect.
   */
  readonly afterDisconnectDays: number
}

/**
 * Keyed by connected-account toolkit slug. YouTube API Services policies:
 * API data may not be stored for more than 30 days, and must be deleted
 * within 7 days of the user revoking access.
 */
export const PROVIDER_DATA_RETENTION_RULES: Readonly<Record<string, ProviderDataRetentionRule>> = {
  youtube: { displayName: 'YouTube', maxInactiveDays: 30, afterDisconnectDays: 7 },
}

export const PROVIDER_DATA_RETENTION_TOOLKITS: readonly string[] = Object.keys(PROVIDER_DATA_RETENTION_RULES)

export function providerDataRetentionRule(toolkitSlug: string): ProviderDataRetentionRule | undefined {
  return Object.hasOwn(PROVIDER_DATA_RETENTION_RULES, toolkitSlug) ? PROVIDER_DATA_RETENTION_RULES[toolkitSlug] : undefined
}

/** What a session's metadata says it read: account ids by toolkit slug. */
export type SessionProviderData = Readonly<Record<string, { readonly accountIds: readonly string[] }>>

/**
 * The days of inactivity after which one session is deleted.
 * `configuredDays` is the agent's auto-delete (agent preference, else app
 * setting; undefined or 0 means never). Each rule-bound toolkit the session
 * read from shortens it: to the rule's maximum while one of the accounts it
 * read from is in `connectedAccountIds` (the accounts connected to Gamut
 * now), to the after-disconnect days once none is. Undefined: never deleted
 * for inactivity.
 */
export function sessionMaxInactiveDays(
  configuredDays: number | undefined,
  providerData: SessionProviderData | undefined,
  connectedAccountIds: ReadonlySet<string>,
): number | undefined {
  let days = configuredDays !== undefined && configuredDays > 0 ? configuredDays : undefined
  for (const [toolkitSlug, read] of Object.entries(providerData ?? {})) {
    const rule = providerDataRetentionRule(toolkitSlug)
    if (!rule) continue
    const connected = read.accountIds.some((id) => connectedAccountIds.has(id))
    const ruleDays = connected ? rule.maxInactiveDays : rule.afterDisconnectDays
    days = days === undefined ? ruleDays : Math.min(days, ruleDays)
  }
  return days
}

/** Whether the session read data a rule applies to: the sweep must look at it even when auto-delete is off. */
export function hasRuledProviderData(providerData: SessionProviderData | undefined): boolean {
  return Object.keys(providerData ?? {}).some((toolkitSlug) => providerDataRetentionRule(toolkitSlug) !== undefined)
}

/**
 * `providerData` with `accountId` of `toolkitSlug` added, or null when it is
 * already there: the session index's merge, so the proxy's repeat calls
 * write nothing.
 */
export function withProviderDataRead(
  providerData: SessionProviderData | undefined,
  toolkitSlug: string,
  accountId: string,
): Record<string, { accountIds: string[] }> | null {
  const accountIds = providerData?.[toolkitSlug]?.accountIds ?? []
  if (accountIds.includes(accountId)) return null
  const copy = Object.fromEntries(Object.entries(providerData ?? {}).map(([slug, read]) => [slug, { ...read, accountIds: [...read.accountIds] }]))
  return { ...copy, [toolkitSlug]: { accountIds: [...accountIds, accountId] } }
}

/**
 * The plain sentence shown in the confirmation before a person deletes an
 * account of `toolkitSlug` (the disconnect the after-disconnect rule answers);
 * undefined for a toolkit with no rule. It speaks of the sessions that used
 * the account only: the rule touches no other.
 */
export function providerDataDisconnectNotice(toolkitSlug: string | undefined): string | undefined {
  const rule = toolkitSlug ? providerDataRetentionRule(toolkitSlug) : undefined
  if (!rule) return undefined
  return `Sessions that used this ${rule.displayName} account will be deleted after ${rule.afterDisconnectDays} days without activity, as ${rule.displayName}'s policies require.`
}
