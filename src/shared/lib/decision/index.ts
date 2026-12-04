import type { AppSettings } from '../config/settings'
import type { BaseDecisionProvider } from './decision-provider'
import { CloudflareDecisionProvider } from './cloudflare-provider'
import { OpenaiDecisionProvider } from './openai-provider'
import { PlatformDecisionProvider } from './platform-provider'
import { TypesafeDecisionProvider } from './typesafe-provider'
import { DEFAULT_DECISION_PROVIDER, type DecisionProviderId } from './types'

export { BaseDecisionProvider } from './decision-provider'
export { DECISION_PROVIDER_IDS, DEFAULT_DECISION_PROVIDER } from './types'
export type { DecisionAnswer, DecisionAnswers, DecisionProviderId, DecisionQuestion, DecisionRequest, DecisionResult, DecisionSettings } from './types'

const providers = {
  platform: new PlatformDecisionProvider(),
  openai: new OpenaiDecisionProvider(),
  typesafe: new TypesafeDecisionProvider(),
  cloudflare: new CloudflareDecisionProvider(),
} satisfies Record<DecisionProviderId, BaseDecisionProvider>

export function getDecisionProvider(id: DecisionProviderId): BaseDecisionProvider {
  return providers[id]
}

/** The selected decision provider (unset means Platform) when it has credentials, else null. */
export function configuredDecisionProviderFrom(
  settings: Pick<AppSettings, 'decision' | 'apiKeys' | 'platformAuth'>,
): BaseDecisionProvider | null {
  const provider = providers[settings.decision?.provider ?? DEFAULT_DECISION_PROVIDER]
  return provider.apiKeyStatusFrom(settings).isConfigured ? provider : null
}
