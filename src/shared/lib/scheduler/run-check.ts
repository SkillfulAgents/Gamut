import { decide } from '@shared/lib/decision/decide'

/** Skip only on a confident no: a wrong skip loses real work, a wrong run costs one turn. */
const SKIP_BELOW = 0.1

const RUN_QUESTION = `Do the instructions call for the agent to act on these events now? Answer yes when the events are something the instructions ask the agent to handle, or when unsure. Answer no only when the instructions make clear that these events need no action.`

/**
 * Ask the decision model whether an automated run is needed. Anything short
 * of a confident no (unsure, refused, failed) runs as before.
 */
export async function checkRunNeeded(instructions: string, events: unknown): Promise<boolean> {
  try {
    const { source, answers } = await decide({
      state: { instructions, events },
      questions: { run: { type: 'yesno', instructions: RUN_QUESTION } },
    })
    const answer = answers.run
    if (answer?.type !== 'yesno' || answer.probability >= SKIP_BELOW) return true
    console.log(`[run-check] Not needed: ${source} gave ${Math.round(answer.probability * 100)}%`)
    return false
  } catch (error) {
    console.warn('[run-check] Decision failed; running as usual:', error)
    return true
  }
}
