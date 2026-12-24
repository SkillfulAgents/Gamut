import { agents } from '@shared/lib/agent-actor'
import type { HostToolResult } from '@shared/lib/agent-actor/host-port'
import { getSettings } from '@shared/lib/config/settings'
import { runOutsideAttribution, runWithOptionalUser } from '@shared/lib/platform-attribution'
import { bindAgentModelChoice } from '@shared/lib/llm-provider/connection-runtime'
import { readAgentPreferences } from '@shared/lib/services/agent-preferences-service'

export function resolved(value: string, sessionEvents?: Record<string, unknown>[]): HostToolResult {
  return sessionEvents ? { status: 'resolved', value, sessionEvents } : { status: 'resolved', value }
}

export function rejected(reason: string): HostToolResult {
  return { status: 'rejected', reason }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error)
}

/** The user who created the session, when one did; tools that act for them attribute to them. */
export async function sessionOwnerOf(agentSlug: string, sessionId: string): Promise<string | undefined> {
  return (await (await agents.require(agentSlug)).sessions.metadata(sessionId))?.createdByUserId ?? undefined
}

// Host tools can run under a collaborator's attribution. Check the plan as
// the scheduler or trigger manager will run the automation.
export async function agentModelChoice(agentSlug: string, model: string | undefined, runAs: string | null | undefined) {
  if (model === undefined) return {}
  return runOutsideAttribution(() => runWithOptionalUser(runAs, async () => {
    const settings = await getSettings()
    return bindAgentModelChoice(model, await readAgentPreferences(agentSlug, settings), settings)
  }))
}

/** The tool input as JSON, or undefined when it does not parse. */
export function parseToolInput<T>(input: string): T | undefined {
  try {
    return JSON.parse(input) as T
  } catch {
    return undefined
  }
}
