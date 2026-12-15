import type { SessionMetadata, SessionOrigin } from '@shared/lib/types/agent'

/** One classification for list visibility and the provenance exposed to list consumers. */
export function sessionOrigin(meta: SessionMetadata | null | undefined): SessionOrigin {
  if (meta?.isScheduledExecution) return 'scheduled'
  if (meta?.isWebhookExecution) return 'webhook'
  if (isAgentIntegrationSession(meta)) return 'integration'
  if (meta?.invokedByAgentSlug) return 'agent'
  if (meta?.mcpInvocation) return 'mcp'
  if (meta?.isWidgetRepair) return 'widget-repair'
  return 'user'
}

/**
 * True when a session is automated (scheduled / webhook / agent integration /
 * x-agent invocation / MCP invocation / widget repair) and has not been promoted to
 * interactive. These sessions
 * are excluded from every user-facing session list (`excludeAutomated`), so
 * per-session signals derived elsewhere — unread-notification flags, badge
 * dots — must skip them too: a signal on a hidden session points at nothing
 * the user can see or clear, and it can never be marked read.
 */
export function isHiddenAutomatedSession(meta: SessionMetadata | null | undefined): boolean {
  return !meta?.promotedToInteractive && sessionOrigin(meta) !== 'user'
}

/**
 * A side chat lives under the answer it was forked from, not in session
 * lists: those lists leave it out with the automated ones.
 */
export function isSideChatSession(meta: SessionMetadata | null | undefined): boolean {
  return !!meta?.sideChatOf
}

/**
 * Left out of every user-facing session list: hidden automation and side
 * chats. Per-session signals (unread flags, activity dots) skip these too,
 * since they would point at nothing in the list.
 */
export function isHiddenFromLists(meta: SessionMetadata | null | undefined): boolean {
  return isHiddenAutomatedSession(meta) || isSideChatSession(meta)
}

/** Legacy family flags remain readable so existing sessions need no migration. */
export function isAgentIntegrationSession(meta: SessionMetadata | null | undefined): boolean {
  return !!(meta?.isAgentIntegrationSession || meta?.agentIntegrationId || meta?.isChatIntegrationSession || meta?.chatIntegrationId)
}
