import { platformAccessTokenFrom } from '@shared/lib/services/platform-auth-service'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import type { ApiKeyStatus } from '../config/settings'
import type { DecisionProviderSettings } from './decision-provider'
import { OpenaiDecisionProvider } from './openai-provider'

/** OpenAI Decisions through the platform proxy: same request, platform token instead of a BYOK key. */
export class PlatformDecisionProvider extends OpenaiDecisionProvider {
  override readonly id = 'platform' as const
  override readonly name = 'Gamut'

  override apiKeyStatusFrom(settings: DecisionProviderSettings): ApiKeyStatus {
    if (platformAccessTokenFrom(settings)) return { isConfigured: true, source: 'settings' }
    return { isConfigured: false, source: 'none' }
  }

  override effectiveApiKeyFrom(settings: DecisionProviderSettings): string | undefined {
    return platformAccessTokenFrom(settings) ?? undefined
  }

  protected override apiBaseUrl(): string {
    return `${getPlatformProxyBaseUrl()}/v1/openai`
  }
}
