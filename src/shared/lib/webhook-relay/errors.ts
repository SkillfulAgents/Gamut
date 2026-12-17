import type { WebhookRelayUnavailableReason } from './types'

const REASONS: Record<WebhookRelayUnavailableReason, string> = {
  not_configured: 'this host has no webhook relay',
  stopped: 'the webhook relay is not running',
  platform_disconnected: 'the platform is not connected',
  listener_unavailable: "this host's webhook listener is not running",
}

/** "<what> are unavailable: <why>", for tool results and errors. */
export function describeWebhookRelayUnavailable(what: string, reason: WebhookRelayUnavailableReason): string {
  return `${what} are unavailable: ${REASONS[reason]}`
}

export class WebhookRelayUnavailableError extends Error {
  constructor(readonly reason: WebhookRelayUnavailableReason) {
    super(describeWebhookRelayUnavailable('Webhooks', reason))
    this.name = 'WebhookRelayUnavailableError'
  }
}

/**
 * The relay refused an endpoint request, in HTTP's terms whatever the relay:
 * 400 for an invalid name, verification profile or filter (the message says
 * which, in words an agent can act on), 404 for an endpoint it doesn't have,
 * 409 when the active endpoint limit is reached. Any other status is the
 * relay's own failure.
 */
export class WebhookEndpointError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message)
    this.name = 'WebhookEndpointError'
  }
}

/** The relay won't mint another endpoint until one is disabled. */
export function isEndpointLimitError(error: unknown): boolean {
  return error instanceof WebhookEndpointError && error.statusCode === 409
}
