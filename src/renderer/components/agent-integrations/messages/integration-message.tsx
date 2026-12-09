import { integrationSetupProviders } from '../setup-providers'
import { GenericIntegrationMessage } from './generic-message'
import type { IntegrationMessageProps } from './types'

/**
 * The same provider draws both sides of a conversation. Incoming cards use
 * the provider's preview; sent cards show the full text from the receipt.
 */
export function IntegrationMessage({ message, renderMarkdown }: Pick<IntegrationMessageProps, 'message' | 'renderMarkdown'>) {
  const stored = message.integration
  if (!stored) return null
  const sent = message.type === 'outbound_chat_message'
  const display = sent ? {
    ...stored,
    request: { ...stored.request, author: stored.request?.author ?? { name: 'Agent' }, text: message.content.text },
  } : stored
  const provider = integrationSetupProviders.find((entry) => entry.slug === display.integration.provider)
  const Preview = provider?.Message ?? GenericIntegrationMessage
  return <Preview mode={sent ? 'sent' : 'received'} display={display} message={message} renderMarkdown={renderMarkdown} iconClassName={provider?.iconClassName} />
}
