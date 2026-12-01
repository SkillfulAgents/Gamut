/**
 * What the app asks of every agent at once: is anything running, which agents
 * a drive change reaches, stop them all. Each question goes through the
 * catalog to the agents' actors, so nothing here knows how an agent runs its
 * container.
 *
 * The catalog lists every saved agent, including ones another process started.
 * An operation on a reference reaches its actor where it runs.
 *
 * Each agent answers for itself: one whose actor cannot be asked is logged
 * and left out, and the rest still answer. A local actor reads what it last
 * saw and cannot fail; one reached over a wire can.
 */
import { agentRegistry } from './registry'
import { agents } from './agent-catalog'
import type { AgentOperations, AgentSlug } from './types'

/** One agent's answer, or `otherwise` (logged) when its actor could not be asked. */
async function answerOf<T>(actor: AgentOperations, question: string, ask: () => Promise<T>, otherwise: T): Promise<T> {
  try {
    return await ask()
  } catch (error) {
    console.error(`[Agents] Could not ask agent ${actor.slug} ${question}:`, error)
    return otherwise
  }
}

/** The agents whose actors see their container running. One that cannot be asked counts as not running, as a failed read of a container does. */
async function running(): Promise<AgentOperations[]> {
  const actors = await agents.list()
  const runs = await Promise.all(actors.map((actor) =>
    answerOf(actor, 'whether its container runs', async () => (await actor.container.status()).status === 'running', false),
  ))
  return actors.filter((_, i) => runs[i])
}

/** Whether any agent's container runs, by what each actor last saw. */
export async function hasRunningAgents(): Promise<boolean> {
  return (await running()).length > 0
}

/** The agents whose containers run, by what each actor last saw. */
export async function runningAgentSlugs(): Promise<AgentSlug[]> {
  return (await running()).map((actor) => actor.slug)
}

/** Agents a drive change reaches only through a restart, and with `orStarting` every start not yet at its drive read too. */
export async function agentsHoldingDrives(options?: { orStarting?: boolean }): Promise<AgentSlug[]> {
  const actors = await agents.list()
  const holding = await Promise.all(actors.map((actor) =>
    answerOf(actor, 'whether it holds its drives', () => actor.container.holdsDrives(options), false),
  ))
  return actors.filter((_, i) => holding[i]).map((actor) => actor.slug)
}

/** Record every running agent as stale: it keeps what it started with until it restarts. */
export async function markRunningAgentsStale(): Promise<void> {
  await Promise.all((await running()).map(async (actor) => {
    try {
      await actor.container.invalidate()
    } catch (error) {
      console.error(`[Agents] Could not mark agent ${actor.slug} stale:`, error)
    }
  }))
}

/**
 * Make every agent's actor once at startup, and wait for each to read its
 * container: actors are made on first use, so without this an agent nobody
 * opens would never see a container still running from before this launch.
 * From then on each actor watches its own.
 */
export async function wakeAgents(discovered: Pick<AgentOperations, 'ready'>[]): Promise<void> {
  console.log(`[Agents] Initializing ${discovered.length} agents...`)
  await Promise.all(discovered.map((agent) => agent.ready()))
  console.log(`[Agents] Initialized ${discovered.length} agents`)
}

// Must accommodate the full escalation chain of one stop: volume preparation
// (20s), then the stop/kill/force chain (25s).
const STOP_TIMEOUT_MS = 50000

/**
 * Give each agent one deadline to read its status and stop its container.
 * Only running containers need a stop, which avoids spawning CLI processes
 * for the rest.
 */
export async function stopAllAgents(): Promise<void> {
  const targets = await agents.list().catch((error: unknown) => {
    console.error('[Agents] Could not list agents during shutdown. Stopping the open handles:', error)
    return agentRegistry.held()
  })
  await Promise.all(targets.map(async (actor) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Container stop timed out')), STOP_TIMEOUT_MS)
      })
      const { status } = await Promise.race([actor.container.status(), deadline])
      if (status === 'running') await Promise.race([actor.container.stop(), deadline])
    } catch (error) {
      console.error(`Failed to stop container for agent ${actor.slug}:`, error)
    } finally {
      clearTimeout(timer)
    }
  }))
}
