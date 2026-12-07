import { getSettings } from '@shared/lib/config/settings'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'
import type { SuggestTodoAgentInput } from './todo-schema'

/** Only the most recently used agents are offered, to keep the request inside every provider's limits. */
export const SUGGEST_AGENT_MAX_OPTIONS = 20
/**
 * The top agent must be this many times as likely as the next one. A ratio,
 * because providers scale probabilities differently: the scale cancels out.
 */
export const SUGGEST_AGENT_MIN_LEAD = 2
const DESCRIPTION_MAX_CHARS = 200

const QUESTION = 'Which agent is best suited to do this todo?'

export interface AgentCandidate {
  slug: string
  name: string
  description?: string
  lastActivityAt: Date | null
}

/**
 * The agent the decision model clearly prefers for this todo, or null when no
 * agent leads the next one by SUGGEST_AGENT_MIN_LEAD, or the call is refused or fails.
 * No summarizer fallback: this runs on every typing pause, and a general model
 * would cost far more per call.
 */
export async function suggestTodoAgent(todo: SuggestTodoAgentInput, agents: AgentCandidate[]): Promise<string | null> {
  const shortlist = [...agents]
    .sort((a, b) => (b.lastActivityAt?.getTime() ?? 0) - (a.lastActivityAt?.getTime() ?? 0))
    .slice(0, SUGGEST_AGENT_MAX_OPTIONS)
  if (shortlist.length === 0) return null
  const settings = await getSettings()
  const provider = configuredDecisionProviderFrom(settings)
  if (!provider) return null
  const options = Object.fromEntries(shortlist.map((agent) => [agent.slug, describe(agent)]))
  try {
    const answers = await provider.decideFrom(settings, {
      state: { todo: { title: todo.title, description: todo.description } },
      questions: { agent: { type: 'choice', instructions: QUESTION, options } },
    })
    const answer = answers.agent
    if (answer?.type !== 'choice' || !Object.hasOwn(options, answer.choice)) return null
    const [top = 0, next = 0] = Object.values(answer.probabilities).sort((a, b) => b - a)
    return top > 0 && top >= next * SUGGEST_AGENT_MIN_LEAD ? answer.choice : null
  } catch (error) {
    console.warn('[todos] Agent suggestion failed:', error instanceof Error ? error.message : error)
    return null
  }
}

function describe(agent: AgentCandidate): string {
  const description = agent.description?.trim().slice(0, DESCRIPTION_MAX_CHARS)
  return description ? `${agent.name}: ${description}` : agent.name
}
