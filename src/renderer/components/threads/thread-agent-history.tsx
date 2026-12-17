import { refreshThreads, threadsQueryKey } from '@renderer/lib/thread-queries'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { SessionRequestCards } from '@renderer/components/layout/session-chat-column'
import { AgentActivityIndicator } from '@renderer/components/messages/agent-activity-indicator'
import { ToolCallItem } from '@renderer/components/messages/tool-call-item'
import { Button } from '@renderer/components/ui/button'
import { SessionBackgroundTasksProvider } from '@renderer/context/session-background-tasks-context'
import type { ThreadModel } from '@renderer/context/thread-context'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { useCancelQueuedMessage, useMessages } from '@renderer/hooks/use-messages'
import { usePendingRequests } from '@shared/lib/tools/requests/use-pending-requests'
import { useMarkThreadRead, type useThreadReplies } from '@renderer/hooks/use-session-threads'
import type { useStickToBottom } from '../messages/use-stick-to-bottom'
import { MessageErrorBoundary } from '../messages/message-error-boundary'
import { selectSource } from '../messages/citation-selection'
import { WithoutSessionTray } from '@renderer/context/session-tray-context'
import { threadHistoryPage } from '@shared/lib/session-threads/thread-history'
import type { ApiMessage, ApiMessageOrBoundary } from '@shared/lib/types/api'
import type { ThreadReply } from '@shared/lib/session-threads/thread-schema'
import { useSessionStop } from '../messages/use-session-stop'
import { useMarkSessionNotificationsRead } from '@renderer/hooks/use-notifications'
import { useVisibleThreadRead } from './use-visible-thread-read'
import { ThreadEntry } from './thread-entry'

interface Props {
  discussionId: string
  childId?: string
  model: ThreadModel
  page: ReturnType<typeof useThreadReplies>
  renderReply: (reply: ThreadReply) => ReactNode
  follow: Pick<ReturnType<typeof useStickToBottom>, 'scrollRef' | 'releaseFollow' | 'writeScrollTop' | 'rememberPosition'>
}

export function ThreadHistory({ discussionId, childId, model, page, renderReply, follow }: Props) {
  const { scrollRef, releaseFollow, writeScrollTop, rememberPosition } = follow
  const { data, hasOlder, fetchOlder, isFetchingOlder, isError, refetch, olderFailed } = useMessages(childId ?? null, model.agentSlug)
  const { data: replies, hasPreviousPage, fetchPreviousPage, isFetchingPreviousPage } = page
  const { excerpt, reply } = model.view.kind === 'chat' ? model.view : {}
  const agentReplyId = excerpt?.messageId ?? (reply?.kind === 'agent' ? reply.id : undefined)
  const targetId = agentReplyId ?? reply?.id

  const { rows, earlier, delivered, answers } = useMemo(() => {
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
    // SQL owns human replies, including merged or queued sends. Use the
    // transcript's user rows only to reconcile delivery.
    const history = threadHistoryPage(replies ?? [], answers, r => r.createdAt, r => r.createdAt, hasPreviousPage, hasOlder)
    return { ...history, delivered, answers }
  }, [data, replies, hasPreviousPage, hasOlder])

  const fetching = isFetchingOlder || isFetchingPreviousPage
  const loading = page.isLoading || (childId && !data && !isError)
  const loadEarlier = earlier === 'agent' ? fetchOlder : fetchPreviousPage
  const anchor = useRef<{ row: HTMLElement; top: number }>()
  const prepend = () => {
    releaseFollow()
    const scroller = scrollRef.current
    const row = scroller?.querySelector<HTMLElement>('[data-message-id]')
    if (row) anchor.current = { row, top: row.offsetTop }
    void loadEarlier()
  }
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (!scroller || !anchor.current || fetching) return
    const { row, top } = anchor.current
    anchor.current = undefined
    if (scroller.contains(row)) {
      // Anchor to an existing row so a new reply at the bottom during
      // pagination doesn't also move the reader.
      writeScrollTop(scroller, scroller.scrollTop + row.offsetTop - top)
      rememberPosition()
    }
  }, [rows, fetching, scrollRef, writeScrollTop, rememberPosition])

  const located = useRef<string>()
  useEffect(() => {
    located.current = undefined
    if (targetId) releaseFollow()
  }, [model.selectedThread, targetId, releaseFollow])
  useEffect(() => {
    if (!targetId || located.current === targetId || loading || fetching) return
    const target = scrollRef.current?.querySelector('[data-thread-target]')
    if (target) {
      located.current = targetId
      target.scrollIntoView({ block: 'center' })
      rememberPosition()
      if (excerpt) selectSource(excerpt)
      return
    }
    if (page.isError || isError || olderFailed || (agentReplyId && !childId)) return
    // Seek the target in its own reader first. Only walk the other
    // reader if an actual gap still separates the target from the tail.
    const loaded = (agentReplyId ? answers : replies)?.some(row => row.id === targetId)
    if (loaded && earlier) void loadEarlier()
    else if (!loaded && agentReplyId && hasOlder) void fetchOlder()
    else if (!loaded && !agentReplyId && hasPreviousPage) void fetchPreviousPage()
    else {
      located.current = targetId
      toast('Reply unavailable')
    }
  }, [
    targetId, agentReplyId, loading, fetching, scrollRef, rememberPosition, excerpt, page.isError,
    isError, olderFailed, childId, answers, replies, earlier, loadEarlier, hasOlder, fetchOlder,
    hasPreviousPage, fetchPreviousPage, model.selectedThread,
  ])

  return (
    <>
      {loading && !page.isLoading && <p role="status" className="p-4">Loading replies…</p>}
      {isError && (
        <Button variant="ghost" onClick={() => void refetch()}>
          Retry loading agent replies
        </Button>
      )}
      {earlier && (
        <button type="button" disabled={fetching} className="px-4 py-1 text-xs text-primary" onClick={prepend}>
          {olderFailed ? 'Retry loading earlier replies' : 'Load earlier replies'}
        </button>
      )}
      {childId ? (
        <WithoutSessionTray allowFilePreview>
          <ThreadAgentHistory
            discussionId={discussionId}
            childId={childId}
            model={model}
            data={data}
            rows={loading ? [] : rows}
            delivered={delivered}
            renderReply={renderReply}
            replyId={agentReplyId}
            scrollerRef={scrollRef}
          />
        </WithoutSessionTray>
      ) : replies?.map(renderReply)}
    </>
  )
}

interface AgentProps extends Pick<Props, 'discussionId' | 'model' | 'renderReply'> {
  childId: string
  data: ApiMessageOrBoundary[] | undefined
  rows: (ThreadReply | ApiMessage)[]
  delivered: Set<string>
  scrollerRef: RefObject<HTMLElement | null>
  replyId?: string
}

function ThreadAgentHistory({ discussionId, childId, model, data, rows, delivered, renderReply, replyId, scrollerRef }: AgentProps) {
  const { agentSlug, agentName, canReply } = model
  const session = { sessionId: childId, agentSlug }

  const { streamingMessage, isActive, isWaitingBackground: isWaitingOnTasks, backgroundTasks } = useMessageStream(childId, agentSlug, [
    'streamingMessage',
    'isActive',
    'isWaitingBackground',
    'backgroundTasks',
  ])
  const { items } = usePendingRequests(session)
  const stop = useSessionStop({ ...session, messages: data, backgroundTasks, isActive, isWaitingOnTasks })
  const cancel = useCancelQueuedMessage()
  const cache = useQueryClient()
  const summary = model.summaries.get(discussionId)
  const receipt = useMarkThreadRead(agentSlug, model.sessionId)
  const notifications = useMarkSessionNotificationsRead()
  const awaitingInput = items.length > 0
  useVisibleThreadRead(
    scrollerRef,
    model.isOpen && (summary?.agentUnreadCount || awaitingInput || replyId) ? summary?.lastAgentMessageUuid : undefined,
    async id => {
      if (summary?.agentUnreadCount) {
        await receipt.mutateAsync({ discussionId, childId, cursor: { throughAgentMessageUuid: id } })
      }
      if (awaitingInput || replyId || model.me.id !== 'local') notifications.mutate(childId)
    },
  )
  const agent = { id: agentSlug, name: agentName || 'Agent' }

  const latest = data?.at(-1)
  const saved = latest?.type === 'assistant' && latest.content.text.trim()
  const streaming = streamingMessage?.trim()
  return (
    <SessionBackgroundTasksProvider {...session}>
      {rows.map((row) => {
        if (!('type' in row)) {
          const uuid = row.queuedUuid
          return (
            <Fragment key={row.id}>
              {renderReply(row)}
              {canReply && uuid && isActive && !delivered.has(uuid) && (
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
                          void refreshThreads(cache, [...threadsQueryKey(model.sessionId), 'replies', agentSlug, discussionId])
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
                <MessageErrorBoundary kind="tool call" raw={tool} itemId={tool.id}>
                  <ToolCallItem
                    {...session}
                    toolCall={tool}
                    messageCreatedAt={row.createdAt}
                    isSessionActive={isActive}
                  />
                </MessageErrorBoundary>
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
      {canReply && stop.dialog}
      {canReply && (isActive || (stop.isWaitingBackground && backgroundTasks.length > 0)) && (
        <Button
          variant="ghost"
          size="sm"
          className="ml-3"
          type="button"
          data-testid="stop-button"
          disabled={stop.isInterrupting}
          onClick={stop.handleInterrupt}
        >
          Stop {agent.name}
        </Button>
      )}
    </SessionBackgroundTasksProvider>
  )
}
