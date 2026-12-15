import { listAgents } from '@shared/lib/services/agent-service'
import { readStoredAgentPreferences } from '@shared/lib/services/agent-preferences-service'
import { deleteSessionRecords } from '@shared/lib/services/session-deletion'
import { listSessionIdsWithPendingWakes } from '@shared/lib/services/scheduled-task-service'
import { sessionIdsInWaits } from '@shared/lib/session-waits'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { getSettings } from '@shared/lib/config/settings'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { hasRuledProviderData, sessionMaxInactiveDays } from '@shared/lib/provider-data-retention/rules'
import { listConnectedProviderDataAccountIds } from '@shared/lib/provider-data-retention/session-marks'
import { PassTask, taskManager, type Service } from '@shared/lib/background-work'

class SessionAutoDeleteMonitor implements Service {
  readonly id = 'session-auto-delete'
  readonly phase = 'background' as const
  private isRunning = false
  private isProcessing = false
  private pollIntervalMs = 4 * 60 * 60 * 1000 // Every 4 hours
  private startupDelayMs = 30_000 // 30 seconds after startup
  private readonly cleanupTask = new PassTask('sessions.auto-delete', () => this.cleanupAllAgents().catch((error) => {
    console.error('[SessionAutoDeleteMonitor] Error in cleanup cycle:', error)
  }))
  readonly tasks = [this.cleanupTask]

  async start(): Promise<void> {
    if (this.isRunning) {
      console.log('[SessionAutoDeleteMonitor] Already running')
      return
    }

    this.isRunning = true
    console.log('[SessionAutoDeleteMonitor] Starting monitor...')

    await taskManager().ensureEvery(this.cleanupTask.type, this.cleanupTask.spec, {
      intervalMs: this.pollIntervalMs,
      initialDelayMs: this.startupDelayMs,
    })

    console.log(
      `[SessionAutoDeleteMonitor] Monitor started, first run in ${this.startupDelayMs / 1000}s, then every ${this.pollIntervalMs / 3_600_000}h`
    )
  }

  stop(): void {
    background(taskManager().cancel(this.cleanupTask.type), { name: 'session-auto-delete-monitor.cancel-cleanup' })
    this.isRunning = false
    console.log('[SessionAutoDeleteMonitor] Monitor stopped')
  }

  private async cleanupAllAgents(): Promise<void> {
    if (this.isProcessing) return
    this.isProcessing = true

    try {
      const globalDefault = (await getSettings()).app?.autoDeleteInactiveDays
      const agents = await listAgents()
      const connectedAccountIds = await readConnectedProviderDataAccounts()

      for (const agent of agents) {
        try {
          const agentPrefs = await readStoredAgentPreferences(agent.slug)
          const configuredDays = agentPrefs.autoDeleteInactiveDays ?? globalDefault
          await this.cleanupAgent(agent, configuredDays, connectedAccountIds)
        } catch (error) {
          console.error(
            `[SessionAutoDeleteMonitor] Error cleaning agent ${agent.slug}:`,
            error
          )
        }
      }
    } finally {
      this.isProcessing = false
    }
  }

  /**
   * Every session follows `configuredDays` (undefined or 0: never), except
   * one that read data under a provider rule (YouTube), which follows the
   * rule (`sessionMaxInactiveDays`). `connectedAccountIds` null means the
   * account lookup failed: such a session is then held to the rule's longer,
   * still-connected days rather than guessed to be disconnected.
   */
  private async cleanupAgent(
    actor: AgentOperations,
    configuredDays: number | undefined,
    connectedAccountIds: ReadonlySet<string> | null,
  ): Promise<void> {
    const agentSlug = actor.slug
    const autoDeleteOn = configuredDays !== undefined && configuredDays > 0
    const metadata = await actor.sessions.readMetadata()
    // With auto-delete off, only sessions under a provider rule can go, and
    // most agents have none: skip listing their sessions.
    if (!autoDeleteOn && !Object.values(metadata).some((meta) => hasRuledProviderData(meta.providerData))) return

    const sessions = await actor.sessions.list()
    if (sessions.length === 0) return

    const now = Date.now()
    // A long-sleeping session can be inactive far past the cutoff by design —
    // deleting it would silently destroy the very session its wake resumes.
    const pendingWakeSessionIds = await listSessionIdsWithPendingWakes(agentSlug)
    // A session waiting on another, or waited on, would leave the other end with no answer.
    const waitSessionIds = await sessionIdsInWaits(agentSlug)

    const active = new Set((await actor.live()).activeSessionIds)
    let underRule = 0
    const toDelete = sessions
      .filter((s) => {
        const providerData = metadata[s.id]?.providerData
        if (hasRuledProviderData(providerData)) underRule++
        const days = sessionMaxInactiveDays(
          configuredDays,
          providerData,
          connectedAccountIds ?? new Set(Object.values(providerData ?? {}).flatMap((read) => read.accountIds)),
        )
        if (days === undefined) return false
        if (s.lastActivityAt.getTime() >= now - days * 86_400_000) return false
        if (metadata[s.id]?.starred) return false
        if (active.has(s.id)) return false
        if (pendingWakeSessionIds.has(s.id)) return false
        if (waitSessionIds.has(s.id)) return false
        return true
      })
      .map((s) => s.id)

    if (toDelete.length === 0) return

    // Lets go of each deleted session's stream too.
    const deletedIds = await actor.sessions.deleteMany(toDelete)

    // What the host keeps about them, as a single delete removes it. Of
    // `deletedIds`, not `toDelete`: a session whose delete failed still
    // exists, and keeps its records.
    try {
      await deleteSessionRecords(agentSlug, deletedIds)
    } catch (error) {
      console.error(
        `[SessionAutoDeleteMonitor] Failed to clean the records of deleted sessions for ${agentSlug}:`,
        error
      )
    }

    const rule = autoDeleteOn ? `older than ${configuredDays} days` : 'auto-delete off'
    console.log(
      `[SessionAutoDeleteMonitor] Deleted ${deletedIds.length}/${toDelete.length} inactive sessions for agent ${agentSlug} (${rule}${underRule > 0 ? `; ${underRule} sessions under provider data retention` : ''})`
    )
  }
}

/** The account lookup the provider rules need, or null when it failed (reported; the sweep goes on). */
async function readConnectedProviderDataAccounts(): Promise<Set<string> | null> {
  try {
    return await listConnectedProviderDataAccountIds()
  } catch (error) {
    captureException(error, { tags: { service: 'session-auto-delete', op: 'provider-data-accounts' } })
    return null
  }
}

const globalForMonitor = globalThis as unknown as {
  sessionAutoDeleteMonitor: SessionAutoDeleteMonitor | undefined
}

export const sessionAutoDeleteMonitor =
  globalForMonitor.sessionAutoDeleteMonitor ?? new SessionAutoDeleteMonitor()

if (process.env.NODE_ENV !== 'production') {
  globalForMonitor.sessionAutoDeleteMonitor = sessionAutoDeleteMonitor
}
