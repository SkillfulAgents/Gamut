import { z } from 'zod'
import { BaseDecisionProvider, type DecisionProviderSettings } from './decision-provider'
import { decodeSystemOne, encodeSystemOne } from './systemone'
import type { DecisionAnswers, DecisionRequest } from './types'

/** Workers AI wraps the System One answer in its standard `{ result }` envelope. */
const envelopeSchema = z.object({ result: z.unknown() })

/** The account to call: a saved ID takes precedence over `CLOUDFLARE_ACCOUNT_ID`. */
export function cloudflareAccountIdFrom(settings: DecisionProviderSettings): string | undefined {
  return settings.apiKeys?.cloudflareAccountId || process.env.CLOUDFLARE_ACCOUNT_ID || undefined
}

/** Cloudflare Clef on Workers AI (`POST /accounts/:id/ai/run/@cf/cloudflare/<model>`). */
export class CloudflareDecisionProvider extends BaseDecisionProvider {
  readonly id = 'cloudflare' as const
  readonly name = 'Cloudflare'
  protected readonly settingsKeyField = 'cloudflareApiToken' as const
  protected readonly envVarName = 'CLOUDFLARE_API_TOKEN'

  /** The key status is the token's alone, so Settings can still show and remove a token saved without an account ID. */
  override isConfiguredFrom(settings: DecisionProviderSettings): boolean {
    return super.isConfiguredFrom(settings) && cloudflareAccountIdFrom(settings) !== undefined
  }

  private accountUrl(settings: DecisionProviderSettings): string {
    const accountId = cloudflareAccountIdFrom(settings)
    if (!accountId) throw new Error('Enter your Cloudflare account ID first.')
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}`
  }

  protected endpointUrl(settings: DecisionProviderSettings, model: string): string {
    return `${this.accountUrl(settings)}/ai/run/@cf/cloudflare/${encodeURIComponent(model)}`
  }

  // Needs the account ID first; also proves the token can use Workers AI.
  protected keyCheckUrl(settings: DecisionProviderSettings): string {
    return `${this.accountUrl(settings)}/ai/models/search?per_page=1`
  }

  protected encode(request: DecisionRequest, model: string): unknown {
    return encodeSystemOne(request, model)
  }

  protected decode(body: unknown): DecisionAnswers {
    return decodeSystemOne(envelopeSchema.parse(body).result)
  }
}
