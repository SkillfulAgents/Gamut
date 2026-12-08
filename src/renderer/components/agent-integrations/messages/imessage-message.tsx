import { cn } from '@shared/lib/utils/cn'
import { BubbleTail } from './bubble-tail'
import { IntegrationEventLine, IntegrationMessageFooter, formatSentAt, sentAtOf } from './message-parts'
import type { IntegrationMessageProps } from './types'

/** Messages viewed from the user's side: their blue bubble or the agent's grey reply. */
export function IMessageIntegrationMessage({ display, message, mode, iconClassName }: IntegrationMessageProps) {
  const { request, source } = display
  const sent = mode === 'sent'
  const sentAt = formatSentAt(sentAtOf(display, message.createdAt))
  const conversation = source.kind !== 'direct' && source.title && source.title !== request?.author?.name ? source.title : undefined
  return (
    <div className={cn('flex w-full max-w-[560px] flex-col gap-1.5', sent ? 'items-start' : 'items-end')} data-testid="integration-message" data-provider="imessage">
      <IntegrationEventLine display={display} iconClassName={iconClassName} details={[sent && source.title ? `To ${source.title}` : undefined, sentAt]} />
      {!sent && (request?.author || conversation) && (
        <div className="max-w-full truncate pr-3 text-[11px] text-muted-foreground" data-testid="integration-message-author">
          {request?.author?.name}{conversation && <span> in {conversation}</span>}
        </div>
      )}
      <div className={cn('relative isolate max-w-[85%]', sent ? 'ml-2.5' : 'mr-2.5')}>
        <div
          className={cn('whitespace-pre-wrap break-words rounded-[18px] px-3 py-[7px] text-[15px] leading-snug', sent ? 'bg-[#E9E9EB] text-zinc-900 dark:bg-[#303033] dark:text-white' : 'bg-[#0B84FF] text-white')}
          data-testid="integration-message-request"
        >
          {request?.text || <span className="italic opacity-80">Attachment</span>}
        </div>
        <BubbleTail side={sent ? 'left' : 'right'} className={sent ? 'text-[#E9E9EB] dark:text-[#303033]' : 'text-[#0B84FF]'} />
      </div>
      <IntegrationMessageFooter display={display} message={message} link={request?.url ?? source.url} className="mt-0.5" />
    </div>
  )
}
