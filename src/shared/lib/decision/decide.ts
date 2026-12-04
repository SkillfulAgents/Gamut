import { getSettings } from '../config/settings'
import { configuredDecisionProviderFrom } from './index'
import { decideWithSummarizer } from './summarizer-fallback'
import type { DecisionRequest, DecisionResult } from './types'

/**
 * Ask the selected decision model. When none is configured, or its call
 * fails, the summarizer model answers in the same shape. A refused answer is
 * still an answer, so it never falls back.
 */
export async function decide(request: DecisionRequest): Promise<DecisionResult> {
  const settings = await getSettings()
  const provider = configuredDecisionProviderFrom(settings)
  if (provider) {
    try {
      return { source: 'decision-model', answers: await provider.decideFrom(settings, request) }
    } catch (error) {
      console.warn(`[decision] ${provider.name} failed; falling back to the summarizer model:`, error)
    }
  }
  return { source: 'summarizer', answers: await decideWithSummarizer(settings, request) }
}
