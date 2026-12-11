import { cn } from '@shared/lib/utils/cn'
import { BubbleTail } from './bubble-tail'
import { IntegrationEventLine, IntegrationMessageFooter, formatSentAt, sentAtOf } from './message-parts'
import type { IntegrationMessageProps } from './types'

/** A Telegram bubble: sender name in the accent color, text, then the time tucked in the corner. */
export function TelegramIntegrationMessage({ display, message, mode, iconClassName }: IntegrationMessageProps) {
  const { request, source } = display
  const sent = mode === 'sent'
  const sentAt = sentAtOf(display, message.createdAt)
  const time = sentAt?.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const conversation = source.kind !== 'direct' && source.title && source.title !== request?.author?.name ? source.title : undefined
  return (
    <div className={cn('flex w-full max-w-[560px] flex-col gap-1.5', sent ? 'items-start' : 'items-end')} data-testid="integration-message" data-provider="telegram">
      <IntegrationEventLine
        display={display}
        iconClassName={iconClassName}
        // The bubble shows the time; an older message also needs its date.
        details={[sent && source.title ? `To ${source.title}` : conversation, sentAt && time !== formatSentAt(sentAt) ? formatSentAt(sentAt) : undefined]}
      />
      <div className={cn('relative isolate max-w-[85%]', sent ? 'ml-2.5' : 'mr-2.5')}>
        <div className={cn('rounded-[14px] px-2.5 py-1.5 text-[15px] leading-snug text-[#0F1419] shadow-[0_1px_1px_rgba(0,0,0,0.12)] dark:text-white', sent ? 'bg-[#F1F4F6] dark:bg-[#233344]' : 'bg-[#EEFFDE] dark:bg-[#2B5278]')}>
          {request?.author && (
            <div className="truncate text-[13px] font-semibold text-[#168ACD] dark:text-[#8CC4F2]" data-testid="integration-message-author">
              {request.author.name}
            </div>
          )}
          <div className="whitespace-pre-wrap break-words" data-testid="integration-message-request">
            {request?.text || <span className="italic opacity-70">Attachment</span>}
            {/* An invisible copy of the time row reserves exactly its width, so the last line never runs under it. */}
            {time && (
              <span className="invisible inline-flex items-center gap-0.5 whitespace-nowrap pl-2 text-[11px] tabular-nums" aria-hidden>
                {time}
                {!sent && <span className="inline-block w-[18px]" />}
              </span>
            )}
          </div>
          {time && (
            <div className={cn('-mt-4 flex items-center justify-end gap-0.5 text-[11px] tabular-nums', sent ? 'text-muted-foreground' : 'text-[#4FAE4E] dark:text-[#7DA8D3]')}>
              {time}
              {!sent && <svg viewBox="0 0 18 12" width="18" height="12" aria-hidden className="shrink-0">
                <path d="M1 6.6 4 9.6 10 2.6M6.4 6.6 9.4 9.6 15.4 2.6" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>}
            </div>
          )}
        </div>
        <BubbleTail side={sent ? 'left' : 'right'} className={sent ? 'text-[#F1F4F6] dark:text-[#233344]' : 'text-[#EEFFDE] dark:text-[#2B5278]'} />
      </div>
      <IntegrationMessageFooter display={display} message={message} link={request?.url ?? source.url} className="mt-0.5" />
    </div>
  )
}
