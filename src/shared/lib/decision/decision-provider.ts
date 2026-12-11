import type { ApiKeySettings, ApiKeyStatus, AppSettings } from '../config/settings'
import { NonRetryableError, withRetry } from '../utils/retry'
import { DECISION_CATALOGS, defaultDecisionModel } from './builtin-catalogs'
import type { DecisionAnswers, DecisionModelDefinition, DecisionProviderId, DecisionRequest } from './types'

/** The global settings a decision provider reads its key from. */
export type DecisionProviderSettings = Pick<AppSettings, 'apiKeys' | 'platformAuth'>

const DECISION_TIMEOUT_MS = 10_000

export abstract class BaseDecisionProvider {
  abstract readonly id: DecisionProviderId
  abstract readonly name: string

  /** Which field in ApiKeySettings stores this provider's key. */
  protected abstract readonly settingsKeyField: keyof ApiKeySettings
  /** Environment variable name for this provider's key. */
  protected abstract readonly envVarName: string

  protected abstract endpointUrl(settings: DecisionProviderSettings, model: string): string
  /** Cheap authenticated GET used to check a key before saving it. */
  protected abstract keyCheckUrl(settings: DecisionProviderSettings): string
  protected abstract encode(request: DecisionRequest, model: string): unknown
  protected abstract decode(body: unknown): DecisionAnswers

  getBuiltinCatalog(): readonly DecisionModelDefinition[] {
    return DECISION_CATALOGS[this.id]
  }

  apiKeyStatusFrom(settings: DecisionProviderSettings): ApiKeyStatus {
    if (settings.apiKeys?.[this.settingsKeyField]) return { isConfigured: true, source: 'settings' }
    if (process.env[this.envVarName]) return { isConfigured: true, source: 'env' }
    return { isConfigured: false, source: 'none' }
  }

  /** Whether it can be called: it has a key, and whatever else the provider needs. */
  isConfiguredFrom(settings: DecisionProviderSettings): boolean {
    return this.apiKeyStatusFrom(settings).isConfigured
  }

  /** The key to call with: settings take precedence over the env var. */
  effectiveApiKeyFrom(settings: DecisionProviderSettings): string | undefined {
    return settings.apiKeys?.[this.settingsKeyField] || process.env[this.envVarName]
  }

  async validateKey(apiKey: string, settings: DecisionProviderSettings): Promise<{ valid: boolean; error?: string }> {
    try {
      const res = await fetch(this.keyCheckUrl(settings), { headers: { Authorization: `Bearer ${apiKey}` } })
      return res.ok ? { valid: true } : { valid: false, error: `${this.name} rejected the key (${res.status})` }
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : 'Validation failed' }
    }
  }

  /** Ask every question in one call. Throws if any question comes back unanswered. */
  async decideFrom(settings: DecisionProviderSettings, request: DecisionRequest): Promise<DecisionAnswers> {
    const apiKey = this.effectiveApiKeyFrom(settings)
    if (!apiKey) throw new Error(`No API key configured for ${this.name}.`)
    const model = defaultDecisionModel(this.id).id
    const url = this.endpointUrl(settings, model)
    const body = JSON.stringify(this.encode(request, model))
    // A decision is meant to be fast: give up after DECISION_TIMEOUT_MS, retry a failed call only once.
    const response = await withRetry(async () => {
      let res: Response
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
        })
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new NonRetryableError(`${this.name} decision request timed out after ${DECISION_TIMEOUT_MS / 1000}s`)
        }
        throw error
      }
      if (res.ok) return res
      const message = `${this.name} decision request failed (${res.status}): ${(await res.text()).slice(0, 500)}`
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new NonRetryableError(message, res.status)
      throw new Error(message)
    }, 2, 500)
    const answers = this.decode(await response.json())
    const missing = Object.keys(request.questions).filter(name => !(name in answers))
    if (missing.length > 0) throw new Error(`${this.name} decision response is missing answers for: ${missing.join(', ')}`)
    for (const [name, question] of Object.entries(request.questions)) {
      const answer = answers[name]
      // One probability per level: a level the provider left out has probability 0.
      if (question.type === 'score' && answer.type === 'score') answer.probabilities = question.levels.map((_, level) => answer.probabilities[level] ?? 0)
    }
    return answers
  }
}
