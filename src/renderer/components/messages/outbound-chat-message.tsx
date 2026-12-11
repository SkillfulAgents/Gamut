import { Send } from 'lucide-react'
import type { ApiOutboundChatMessage } from '@shared/lib/types/api'
import { IntegrationMessage } from '@renderer/components/agent-integrations/messages/integration-message'
import { formatSentAt } from '@renderer/components/agent-integrations/messages/message-parts'
import { AgentMarkdown } from './agent-markdown'

export function OutboundChatMessage({ item, agentSlug }: { item: ApiOutboundChatMessage; agentSlug: string }) {
  const renderMarkdown = (text: string) => (
    <div dir="auto" className="prose prose-sm max-w-none break-words text-foreground dark:prose-invert [&_p]:whitespace-pre-wrap [&_p+p]:mt-2">
      <AgentMarkdown text={text} mode="settled" agentSlug={agentSlug} />
    </div>
  )
  if (item.integration) {
    return (
      <div className="max-w-[80%]" data-message-id={item.id}>
        <IntegrationMessage message={item} renderMarkdown={renderMarkdown} />
      </div>
    )
  }
  const sentAt = new Date(item.createdAt)
  return (
    <div className="max-w-[80%] space-y-1.5" data-message-id={item.id}>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Send className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Sent to chat</span>
        {!Number.isNaN(sentAt.getTime()) && (
          <time dateTime={sentAt.toISOString()} className="tabular-nums">{formatSentAt(sentAt)}</time>
        )}
      </div>
      {renderMarkdown(item.content.text)}
    </div>
  )
}
