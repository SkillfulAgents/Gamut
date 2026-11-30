import type { AgentActor } from '@shared/lib/agent-actor/types'
import { background } from '@shared/lib/background'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import type { WidgetRefreshOutcome, WidgetRefreshRequest } from '@shared/lib/widgets/agent-widget-refreshes'
import { containerWidgetRefreshResponseSchema } from '@shared/lib/widgets/widget-schema'

const CONTAINER_REFRESH_TIMEOUT_MS = 180_000

/**
 * One refresh of a widget: the agent's container runs the widget's script, and
 * the renderer hears that it started and how it ended. The agent's actor runs
 * it (`actor.widgets`), with its own container.
 *
 * When the refresh comes back with a script failure, `widget-repair-service`
 * opens an automated session asking the agent to fix its own script. Only a
 * script failure counts: a container that never answered is the platform's
 * problem, not the agent's.
 */
export async function runWidgetRefresh(
  agent: Pick<AgentActor, 'slug' | 'container'>,
  widgetSlug: string,
  request: WidgetRefreshRequest,
): Promise<WidgetRefreshOutcome> {
  const agentSlug = agent.slug
  if (!request.wake && (await agent.container.status()).status !== 'running') {
    return { ok: false, error: 'Agent is not running', skipped: true }
  }
  globalFeed.publish({
    type: 'widget_refresh_started',
    agentSlug,
    widgetSlug,
    reason: request.reason,
  })
  try {
    if (request.wake) await agent.container.start()
    const response = await agent.container.fetch(`/artifacts/${encodeURIComponent(widgetSlug)}/widget/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: request.reason }),
      signal: AbortSignal.timeout(CONTAINER_REFRESH_TIMEOUT_MS),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error || `Container refused widget refresh (HTTP ${response.status})`)
    }
    const snapshot = containerWidgetRefreshResponseSchema.parse(await response.json())
    // The container also posts widget-snapshot-ready; this covers the mock
    // runtime and any container old enough not to. The handler is idempotent.
    globalFeed.publish({
      type: 'widget_snapshot_ready',
      agentSlug,
      widgetSlug,
      generatedAt: snapshot.generatedAt,
      validUntil: snapshot.validUntil,
      htmlHash: snapshot.htmlHash,
      error: snapshot.lastError,
    })
    // The container ran and the SCRIPT failed — that is the agent's code,
    // and no turn is going to notice on its own. Ask the agent to fix it.
    if (snapshot.lastError) {
      const { lastError } = snapshot
      // Loaded on first use: the repair service reaches back to the agent registry.
      background(import('./widget-repair-service').then(({ openWidgetRepairSession }) => openWidgetRepairSession(agentSlug, widgetSlug, lastError)).catch((err) => {
        console.warn(`[WidgetRefresh] repair session for ${agentSlug}/${widgetSlug} failed:`, err)
      }), { name: 'widget-refresh.open-repair-session' })
    }
    return { ok: true, snapshot }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[WidgetRefresh] ${agentSlug}/${widgetSlug} (${request.reason}) failed: ${message}`)
    globalFeed.publish({
      type: 'widget_refresh_failed',
      agentSlug,
      widgetSlug,
      error: message,
    })
    return { ok: false, error: message }
  }
}
