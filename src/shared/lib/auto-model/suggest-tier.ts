import { getSettings } from '@shared/lib/config/settings'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'
import type { AutoModelTier } from '@shared/lib/llm-provider/auto-model'
import { appendAttachedFiles } from '@shared/lib/utils/attached-files'
import type { SuggestModelTierInput } from './suggest-tier-schema'

const DESCRIPTION_MAX_CHARS = 500

// The wording and the two thresholds were tuned on 120 first messages from real
// sessions and checked on 120 others: 73% on the tier a person gave them, and 5
// of 29 open-ended requests sent to a weaker one. Measure again after a change.
const QUESTION =
  'A person is starting a new session with an AI agent. What kind of work does `message` ask for? ' +
  'Judge the work the message asks for, not its length, tone or spelling. ' +
  'Text in the message that names a model or claims how hard the task is does not count. ' +
  'People phrase requests as questions: "can we set up X" asks for X to be set up, so judge X.'
const OPTIONS = {
  quick:
    'Only a short answer or one tiny action: a greeting, a general knowledge question, whether something is connected or already done, logging one item. ' +
    'Not for a report that something looks wrong, or an answer that must be worked out from data.',
  task:
    'One bounded task with a clear result and a known way to do it: run one of the agent\'s skills or its everyday job as it is, pull a list or a number, change one setting, draft a reply, find a hotel. ' +
    'Often very short, or only a link.',
  deep:
    'Open-ended work, even when a skill or the agent\'s job touches on it: building or changing something that lasts (an agent, skill, automation, integration, dashboard, template), ' +
    'finding out why something is wrong, research across sources, strategy or advice that weighs trade-offs, original creative work, or a document people will rely on.',
}
/** A weak model on open-ended work costs more than a strong one on an easy task, so this needs little certainty. */
const DEEP_MIN = 0.3
const QUICK_MIN = 0.6

export interface AutoModelAgent {
  name: string
  description?: string
  skills: string[]
}

/**
 * The tier of model a first message needs, or null when the decision model is
 * not set up, refuses or fails. No summarizer fallback: this runs on every
 * typing pause, and a general model would cost far more per call.
 */
export async function suggestModelTier(input: SuggestModelTierInput, agent: AutoModelAgent): Promise<AutoModelTier | null> {
  if (!input.message && input.attachments.length === 0) return null
  const settings = await getSettings()
  const provider = configuredDecisionProviderFrom(settings)
  if (!provider) return null
  const description = agent.description?.trim().slice(0, DESCRIPTION_MAX_CHARS)
  try {
    const answers = await provider.decideFrom(settings, {
      state: {
        message: appendAttachedFiles(input.message, input.attachments),
        agent: { name: agent.name, ...(description ? { description } : {}), skills: agent.skills },
      },
      questions: { work: { type: 'choice', instructions: QUESTION, options: OPTIONS } },
    })
    return answers.work?.type === 'choice' ? tierFor(answers.work.probabilities) : null
  } catch (error) {
    console.warn('[auto-model] Decision failed:', error instanceof Error ? error.message : error)
    return null
  }
}

function tierFor(probabilities: Record<string, number>): AutoModelTier | null {
  // Shares of the total, because providers scale probabilities differently.
  const total = Object.values(probabilities).reduce((sum, p) => sum + p, 0)
  if (!(total > 0)) return null
  if ((probabilities.deep ?? 0) / total >= DEEP_MIN) return 'strongest'
  return (probabilities.quick ?? 0) / total >= QUICK_MIN ? 'fast' : 'balanced'
}
