import type { DecisionModelDefinition, DecisionProviderId } from './types'

const OPENAI_DECISION_MODELS: readonly DecisionModelDefinition[] = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', isDefault: true },
]

/** Each provider's decision models. Platform serves the OpenAI models its proxy allows. */
export const DECISION_CATALOGS: Record<DecisionProviderId, readonly DecisionModelDefinition[]> = {
  platform: OPENAI_DECISION_MODELS,
  openai: OPENAI_DECISION_MODELS,
  typesafe: [{ id: 'jev-latest', label: 'Jev', isDefault: true }],
  cloudflare: [{ id: 'clef', label: 'Clef', isDefault: true }],
}

export function defaultDecisionModel(providerId: DecisionProviderId): DecisionModelDefinition {
  const catalog = DECISION_CATALOGS[providerId]
  return catalog.find(model => model.isDefault) ?? catalog[0]
}
