import { Fragment, useEffect, useMemo, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { SessionRequestCards } from '@renderer/components/layout/session-chat-column'
import { AgentActivityIndicator } from '@renderer/components/messages/agent-activity-indicator'
import { ToolCallItem } from '@renderer/components/messages/tool-call-item'
import { Button } from '@renderer/components/ui/button'
import { SessionBackgroundTasksProvider } from '@renderer/context/session-background-tasks-context'
import type { ThreadModel } from '@renderer/context/thread-context'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { useCancelQueuedMessage, useInterruptSession, useMessages } from '@renderer/hooks/use-messages'
import { usePendingRequests } from '@shared/lib/tools/requests/use-pending-requests'
import { mergeThreadHistory } from '@shared/lib/session-threads/thread-history'
import type { ApiMessage } from '@shared/lib/types/api'
import type { ThreadReply } from '@shared/lib/session-threads/thread-schema'
import { ThreadEntry } from './thread-entry'

interface Props {
  discussionId: string
  childId: string
  model: ThreadModel
  replies: readonly ThreadReply[]
  renderReply: (reply: ThreadReply) => ReactNode
  replyId?: string
}

export function ThreadAgentHistory({ discussionId, childId, model, replies, renderReply, replyId }: Props) {
  const { agentSlug, agentName, canReply } = model
  const session = { sessionId: childId, agentSlug }
  const { data, hasOlder, fetchOlder, isFetchingOlder, isError, refetch, olderFailed } = useMessages(childId, agentSlug)
  const { streamingMessage, isActive, isWaitingBackground } = useMessageStream(childId, agentSlug, [
    'streamingMessage',
    'isActive',
    'isWaitingBackground',
  ])
  const { items } = usePendingRequests(session)
  const stop = useInterruptSession()
  const cancel = useCancelQueuedMessage()
  const cache = useQueryClient()
  const agent = { id: agentSlug, name: agentName || 'Agent' }

  const history = useMemo(() => {
    const answers: ApiMessage[] = []
    const delivered = new Set<string>()
    for (const message of data ?? []) {
      if (message.type === 'user') {
        delivered.add(message.id)
        for (const id of message.mergedSendUuids ?? []) delivered.add(id)
      } else if (message.type === 'assistant' && (message.content.text.trim() || message.toolCalls.length)) {
        answers.push(message)
      }
    }
    // People already have durable reply rows, including merged or queued sends.
    const rows = mergeThreadHistory(replies, answers, r => r.createdAt, r => r.createdAt)
    return { rows, delivered }
  }, [data, replies])

  const latest = data?.at(-1)
  useEffect(() => {
    if (!replyId || !data || isFetchingOlder || isError || olderFailed) return
    if (history.rows.some((row) => row.id === replyId)) return
    if (hasOlder) void fetchOlder()
  }, [data, replyId, isFetchingOlder, history, hasOlder, fetchOlder, isError, olderFailed])
  const saved = latest?.type === 'assistant' && latest.content.text.trim()
  const streaming = streamingMessage?.trim()
  return (
    <SessionBackgroundTasksProvider {...session}>
      {isError && (
        <Button variant="ghost" onClick={() => void refetch()}>
          Retry loading agent replies
        </Button>
      )}
      {hasOlder && (
        <Button variant="ghost" disabled={isFetchingOlder} onClick={() => void fetchOlder()}>
          Load earlier agent replies
        </Button>
      )}
      {history.rows.map((row) => {
        if (!('type' in row)) {
          const uuid = row.queuedUuid
          return (
            <Fragment key={row.id}>
              {renderReply(row)}
              {canReply && uuid && isActive && !history.delivered.has(uuid) && (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="cancel-queued-message"
                  disabled={cancel.isPending}
                  onClick={() =>
                    cancel.mutate(
                      { ...session, uuid },
                      {
                        onSuccess: ({ cancelled }) => {
                          void cache.invalidateQueries({
                            queryKey: ['session-threads', model.sessionId, 'replies', agentSlug, discussionId],
                          })
                          toast(cancelled ? 'Agent request canceled' : 'Agent already picked up the request')
                        },
                        onError: () => toast.error('Could not cancel the agent request'),
                      },
                    )
                  }
                >
                  Cancel queued request
                </Button>
              )}
            </Fragment>
          )
        }
        const text = row.content.text
        return (
          <div
            key={row.id}
            data-message-id={row.id}
            data-thread-target={row.id === replyId ? '' : undefined}
          >
            {text && (
              <ThreadEntry
                agent
                agentSlug={agentSlug}
                person={agent}
                createdAt={row.createdAt}
                text={text}
                quoteSource={{ agent: agentSlug, session: model.sessionId, thread: childId, id: row.id }}
                testId="thread-agent-reply"
              />
            )}
            {row.toolCalls.map((tool) => (
              <div key={tool.id} className="pl-14 pr-4">
                <ToolCallItem
                  {...session}
                  toolCall={tool}
                  messageCreatedAt={row.createdAt}
                  isSessionActive={isActive}
                />
              </div>
            ))}
          </div>
        )
      })}
      {streaming && !(saved && (saved.startsWith(streaming) || streaming.startsWith(saved))) && (
        <ThreadEntry
          agent
          agentSlug={agentSlug}
          person={agent}
          createdAt={new Date()}
          text={streaming}
          testId="thread-streaming"
        />
      )}
      <AgentActivityIndicator {...session} detached />
      {items.length > 0 && <SessionRequestCards items={items} context={{ ...session, readOnly: !canReply }} />}
      {canReply && (isActive || isWaitingBackground) && (
        <Button
          variant="ghost"
          size="sm"
          className="ml-3"
          type="button"
          data-testid="stop-button"
          disabled={stop.isPending}
          onClick={() =>
            stop.mutate(session, {
              onError: () => toast.error('Could not stop the agent'),
            })
          }
        >
          Stop {agent.name}
        </Button>
      )}
    </SessionBackgroundTasksProvider>
  )
}
