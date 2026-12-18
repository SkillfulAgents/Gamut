import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import type { Mention } from '@shared/lib/utils/mentions'
import type { ApiMessage, ApiMessageOrBoundary } from '@shared/lib/types/api'
import { PendingRequestStack } from '@shared/lib/tools/requests/pending-request-stack'
import { renderPendingRequest } from '@shared/lib/tools/requests/pending-request-renderer'
import { PendingRequestErrorBoundary } from '@shared/lib/tools/requests/pending-request-error-boundary'
import { usePendingRequests } from '@shared/lib/tools/requests/use-pending-requests'
import { Button } from '@renderer/components/ui/button'
import { AgentActivityIndicator } from '@renderer/components/messages/agent-activity-indicator'
import { draftFromAgentText } from '@renderer/components/messages/composer-chips'
import { MessageErrorBoundary } from '@renderer/components/messages/message-error-boundary'
import { NotifyOnlyHint } from '@renderer/components/messages/notify-only-hint'
import { carriesSend, isSentText, isStreamedTextPersisted } from '@renderer/components/messages/pending-message'
import { StopSessionDialog } from '@renderer/components/messages/stop-session-dialog'
import { ToolCallItem } from '@renderer/components/messages/tool-call-item'
import { TypingAnnouncement, TypingBubble } from '@renderer/components/messages/typing-bubble'
import { classifyUserMessage } from '@renderer/components/messages/user-message-kinds'
import { useStickToBottom } from '@renderer/components/messages/use-stick-to-bottom'
import { ProviderErrorPlacement } from '@renderer/components/provider-error/provider-error-placement'
import { appendToSessionDraft, useDraftsStore } from '@renderer/context/drafts-context'
import { SessionBackgroundTasksProvider } from '@renderer/context/session-background-tasks-context'
import { WithoutSessionTray } from '@renderer/context/session-tray-context'
import { useUser } from '@renderer/context/user-context'
import { useAgent } from '@renderer/hooks/use-agents'
import { consumeDiscardedCommand, removePeerUserMessage, useMessageStream, type PeerUserMessage } from '@renderer/hooks/use-message-stream'
import { useInterruptSession, useMessages } from '@renderer/hooks/use-messages'
import { useMarkSessionNotificationsRead } from '@renderer/hooks/use-notifications'
import { useSetSessionMarkedUnread } from '@renderer/hooks/use-sessions'
import { useThreadOnShow } from '@renderer/hooks/use-session-threads'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import { labelBackgroundTasks } from '@renderer/lib/background-task-label'
import { ThreadComposer, type SentThreadReply } from './thread-composer'
import { ThreadEntry, type ThreadPerson } from './thread-entry'

/** Someone whose account is gone: their messages stay. */
const FORMER_MEMBER: ThreadPerson = { id: 'unknown', name: 'Former member' }

/** A reply shown ahead of the transcript: this window's own, or another member's from the stream. */
interface AwaitedReply {
  /** Names it among the replies waiting. */
  localId: string
  uuid?: string
  text: string
  /** It joined a running turn: the runtime gives it an id of its own. */
  queued?: boolean
  /** The last row of the transcript when it was sent. Only a later row can be this reply. */
  after?: string
}

/** A reply this window sent, shown until the transcript holds it. */
interface PendingReply extends SentThreadReply, AwaitedReply {
  /** It did not go: the entry offers to send it again. */
  failed?: boolean
}

/**
 * A row the list draws: an answer, or something a person wrote. Not a turn the
 * system sent in the person's name, and not a marker the runtime left in the
 * transcript (a stop, a boundary), which the main chat draws as chips of its own.
 */
function isThreadRow(row: ApiMessageOrBoundary): row is ApiMessage {
  if (row.type === 'assistant') return true
  if (row.type !== 'user') return false
  const kind = classifyUserMessage(row)
  return !kind.hidden && (!kind.Render || (kind.chrome ?? 'bubble') === 'bubble')
}

/**
 * The replies the transcript does not hold yet. It holds one under the id the
 * server gave it, or in the turn the runtime merged it into. A reply that
 * joined a running turn gets another id from the runtime, and one still on its
 * way has none yet: those are known by their text, among the rows that came
 * after the reply was sent. Not by the time on either: the row's is the
 * server's clock and the reply's is this window's.
 *
 * A row is one reply. `claimed` says which reply each row already is, and
 * gains the rows found here, so two identical replies each wait for their own.
 */
function notInTranscript<Reply extends AwaitedReply>(rows: readonly ApiMessage[], replies: readonly Reply[], claimed: Map<string, string>): Reply[] {
  return replies.filter((reply) => {
    const { uuid, localId } = reply
    const text = reply.text.trim()
    const row = (uuid ? rows.find((candidate) => carriesSend(candidate, uuid)) : undefined)
      ?? (uuid && !reply.queued ? undefined : rows
        .slice(rows.findIndex((candidate) => candidate.id === reply.after) + 1)
        .find((candidate) => candidate.type === 'user' && (claimed.get(candidate.id) ?? localId) === localId && isSentText(candidate.content.text, text)))
    if (row) claimed.set(row.id, localId)
    return !row
  })
}

interface PersonReplyProps {
  /** The transcript row's id, or what stands for it until there is one. */
  id: string
  /** As sent: the reply with the blocks the composer and the server add around it. */
  text: string
  createdAt: Date | string
  sender: ThreadPerson | undefined
  /** Who wrote it when nothing says. */
  unattributed: ThreadPerson
  /** The agent's own name where a reply addressed it, drawn as the chip it was written with. */
  agentMention: readonly Mention[]
  agentSlug: string
}

/** A person's reply. Memoized: the list re-renders with every streamed token of an answer. */
const PersonReply = memo(function PersonReply({ id, text, createdAt, sender, unattributed, agentMention, agentSlug }: PersonReplyProps) {
  const parts = useMemo(() => parseUserMessageParts(text), [text])
  const mentions = useMemo(() => [...parts.mentions, ...agentMention], [parts, agentMention])
  return (
    <div data-message-id={id}>
      <ThreadEntry
        person={sender ?? (parts.sender ? { id: parts.sender, name: parts.sender } : unattributed)}
        createdAt={createdAt}
        text={parts.text}
        files={parts.attachedFiles}
        mentions={mentions}
        agentSlug={agentSlug}
        testId="thread-reply"
      />
      {parts.silent && <NotifyOnlyHint sent className="mb-2 ml-[54px]" />}
    </div>
  )
})

interface ThreadConversationProps {
  agentSlug: string
  parentSessionId: string
  /** The child session. Null until the first reply creates it. */
  threadId: string | null
  /** Its row in the session's thread list, once that has loaded. */
  thread: SessionThread | undefined
  anchorMessageUuid: string | undefined
  /** The message the thread is on, when the parent's loaded messages hold it. */
  anchor: ApiMessage | undefined
  canReply: boolean
  onThreadCreated: (threadId: string) => void
  onRead: () => void
}

/**
 * One thread: the message it is on, what was said under it, and the reply box
 * after the last reply. The data is the child session's own (its transcript,
 * its stream, its requests); the drawing is the thread's, with people and the
 * agent in one left-aligned list.
 */
export function ThreadConversation({
  agentSlug, parentSessionId, threadId, thread, anchorMessageUuid, anchor, canReply, onThreadCreated, onRead,
}: ThreadConversationProps) {
  const { user, isAuthMode } = useUser()
  const { data: agent } = useAgent(agentSlug)
  const agentName = agent?.name
  const agentPerson = useMemo<ThreadPerson>(() => ({ id: agentSlug, name: agentName || 'Agent' }), [agentSlug, agentName])
  const me = useMemo<ThreadPerson>(
    () => (user ? { id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: user.avatarColor } : { id: 'local', name: 'You' }),
    [user],
  )
  // Without accounts every message is the one person's; with them, an unattributed one is from someone who left.
  const unattributed = isAuthMode ? FORMER_MEMBER : me
  const agentMention = useMemo<Mention[]>(() => (agentName ? [{ kind: 'agent', slug: agentSlug, name: agentName }] : []), [agentSlug, agentName])

  const transcript = useMessages(threadId, agentSlug)
  const rows = useMemo(() => (transcript.data ?? []).filter(isThreadRow), [transcript.data])
  const session = { sessionId: threadId, agentSlug }
  const { streamingMessage, isActive, isWaitingBackground, backgroundTasks, typingUsers, peerUserMessages, discardedCommandUuids } = useMessageStream(
    threadId, agentSlug, ['streamingMessage', 'isActive', 'isWaitingBackground', 'backgroundTasks', 'typingUsers', 'peerUserMessages', 'discardedCommandUuids'],
  )
  const { items: requests } = usePendingRequests(session)

  const [pending, setPending] = useState<PendingReply[]>([])
  const setReply = useCallback((localId: string, change: Partial<PendingReply>) =>
    setPending((current) => current.map((reply) => (reply.localId === localId ? { ...reply, ...change } : reply))), [])
  const lastRowId = rows.at(-1)?.id
  // Another member's reply, from the stream, until the transcript holds it. This window's own echo is its pending entry.
  const isOwnEcho = (peer: PeerUserMessage) => !!peer.sender && peer.sender.id === user?.id
  // The stream does not know the transcript: what `after` is for each of the others' replies is kept here, from when it first shows.
  const peerShownAfter = useRef(new Map<string, string | undefined>())
  const peers = peerUserMessages.filter((peer) => !isOwnEcho(peer)).map((peer) => {
    if (!peerShownAfter.current.has(peer.uuid)) peerShownAfter.current.set(peer.uuid, lastRowId)
    return { ...peer, localId: peer.uuid, text: peer.content, after: peerShownAfter.current.get(peer.uuid) }
  })
  // Outlives the replies: one that has left the list must not free its row for an identical one still waiting.
  const claimedRows = useRef(new Map<string, string>())
  const claimed = new Map(claimedRows.current)
  const shownPending = notInTranscript(rows, pending, claimed)
  const shownPeers = notInTranscript(rows, peers, claimed)
  useEffect(() => {
    claimedRows.current = claimed
    const landed = new Set(pending.filter((reply) => !shownPending.includes(reply)).map((reply) => reply.localId))
    if (landed.size > 0) setPending((current) => current.filter((reply) => !landed.has(reply.localId)))
    if (!threadId) return
    for (const peer of peerUserMessages) {
      if (!shownPeers.some((shown) => shown.uuid === peer.uuid)) removePeerUserMessage(threadId, peer.uuid)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- what was found is this render's, and follows from these
  }, [rows, pending, peerUserMessages, threadId, user?.id])

  // A reply that joined a running turn and was dropped with it (a Stop) will never reach the
  // transcript: the runtime names it, and its text goes back to the reply box, as in the main chat.
  const drafts = useDraftsStore()
  useEffect(() => {
    const dropped = pending.filter((reply) => reply.uuid && discardedCommandUuids.includes(reply.uuid))
    if (!threadId || dropped.length === 0) return
    appendToSessionDraft(drafts, threadId, dropped.map((reply) => draftFromAgentText(reply.text.trim(), (slug) => slug)).join('\n\n'), { prepend: true })
    setPending((current) => current.filter((reply) => !dropped.includes(reply)))
    for (const reply of dropped) consumeDiscardedCommand(threadId, reply.uuid!)
  }, [discardedCommandUuids, pending, threadId, drafts])

  const follow = useStickToBottom({ readingRowSelector: '[data-message-id]' })
  const { engageFollow } = follow
  useEffect(() => { engageFollow('instant') }, [engageFollow])

  // Open in a visible drawer is read, as a session open on the page is.
  useThreadOnShow(threadId)
  const { mutateAsync: markNotificationsRead } = useMarkSessionNotificationsRead()
  const { mutateAsync: setMarkedUnread } = useSetSessionMarkedUnread()
  const hasUnread = thread?.hasUnread ?? false
  useEffect(() => {
    if (!threadId || !hasUnread) return
    const markRead = () => {
      if (document.visibilityState !== 'visible') return
      void Promise.allSettled([
        markNotificationsRead(threadId),
        setMarkedUnread({ sessionId: threadId, agentSlug, markedUnread: false }),
      ]).then(onRead)
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [threadId, hasUnread]) // eslint-disable-line react-hooks/exhaustive-deps -- once per unread thread, as SessionView does per session

  // Stop ends the answer. Background tasks are the person's call: with any open, ask whether they go too.
  const interrupt = useInterruptSession()
  const [stopDialogOpen, setStopDialogOpen] = useState(false)
  const stopDialogTasks = useMemo(() => (stopDialogOpen ? labelBackgroundTasks(backgroundTasks, transcript.data) : []), [stopDialogOpen, backgroundTasks, transcript.data])
  useEffect(() => { if (backgroundTasks.length === 0) setStopDialogOpen(false) }, [backgroundTasks.length])
  const stop = (scope: 'turn' | 'all') => {
    setStopDialogOpen(false)
    if (threadId && !interrupt.isPending) interrupt.mutate({ sessionId: threadId, agentSlug, scope })
  }

  const anchorParts = useMemo(() => (anchor?.type === 'user' ? parseUserMessageParts(anchor.content.text) : null), [anchor])
  const streamed = streamingMessage?.trim()
  const replyCount = rows.filter((row) => row.type === 'user' || row.content.text.trim()).length + shownPending.filter((reply) => !reply.failed).length + shownPeers.length
  const typists = typingUsers.filter((typist) => typist.id !== user?.id)

  const personReply = (id: string, text: string, createdAt: Date | string, sender: ThreadPerson | undefined) => (
    <PersonReply key={id} id={id} text={text} createdAt={createdAt} sender={sender} unattributed={unattributed} agentMention={agentMention} agentSlug={agentSlug} />
  )

  return (
    // A keyboard-scrollable region, like the main message list.
    /* eslint-disable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions */
    <div
      ref={follow.scrollRef}
      data-testid="thread-replies"
      data-thread-session={threadId ?? undefined}
      className="min-h-0 flex-1 overflow-y-auto pt-2"
      style={{ overflowAnchor: 'none' }}
      onScroll={follow.handleScroll}
      onWheel={follow.handleWheelGesture}
      onTouchStart={follow.handleTouchStart}
      onTouchMove={follow.handleTouchMove}
      onTouchEnd={follow.handleTouchEnd}
      onTouchCancel={follow.handleTouchEnd}
      onPointerDown={follow.handlePointerDown}
      onKeyDown={follow.handleScrollKey}
      role="region"
      aria-label="Thread replies"
      tabIndex={0}
    >
      <div ref={follow.contentRef}>
        {anchor && (
          <ThreadEntry
            agent={anchor.type === 'assistant'}
            person={anchor.type === 'assistant'
              ? agentPerson
              : anchor.sender ?? (anchorParts?.sender ? { id: anchorParts.sender, name: anchorParts.sender } : unattributed)}
            createdAt={anchor.createdAt}
            text={anchorParts?.text ?? anchor.content.text}
            files={anchorParts?.attachedFiles}
            mentions={anchorParts?.mentions}
            agentSlug={agentSlug}
            testId="thread-parent"
          />
        )}
        {replyCount > 0 && (
          <div className="mx-4 my-2 flex items-center gap-2 text-xs text-muted-foreground">
            {/* Of what is loaded: the count is not kept anywhere, so earlier pages are left out of it. */}
            {!transcript.hasOlder && <>{replyCount} {replyCount === 1 ? 'reply' : 'replies'}</>}
            <span className="h-px flex-1 bg-border" />
          </div>
        )}
        {threadId && !transcript.data && !transcript.isError && shownPending.length === 0 && <p role="status" className="p-4">Loading replies…</p>}
        {transcript.isError && (
          <Button type="button" variant="ghost" onClick={() => void transcript.refetch()}>Retry loading replies</Button>
        )}
        {transcript.hasOlder && (
          <button type="button" disabled={transcript.isFetchingOlder} className="px-4 py-1 text-xs text-primary" onClick={() => { follow.releaseFollow(); void transcript.fetchOlder() }}>
            Load earlier replies
          </button>
        )}
        {/* The thread's own drawer state is not offered from inside its parent's drawer. */}
        <WithoutSessionTray>
          <SessionBackgroundTasksProvider sessionId={threadId} agentSlug={agentSlug}>
            {rows.map((row) => row.type === 'user'
              ? personReply(row.id, row.content.text, row.createdAt, row.sender ?? (row.agentSender && { id: row.agentSender.slug, name: row.agentSender.name }))
              : (
                <div key={row.id} data-message-id={row.id}>
                  {row.content.text && (
                    <ThreadEntry agent person={agentPerson} createdAt={row.createdAt} text={row.content.text} agentSlug={agentSlug} testId="thread-agent-reply" />
                  )}
                  {row.toolCalls.map((tool) => (
                    <div key={tool.id} className="pl-14 pr-4">
                      <MessageErrorBoundary kind="tool call" raw={tool} itemId={tool.id}>
                        <ToolCallItem sessionId={threadId ?? undefined} agentSlug={agentSlug} toolCall={tool} messageCreatedAt={row.createdAt} isSessionActive={isActive} />
                      </MessageErrorBoundary>
                    </div>
                  ))}
                </div>
              ))}
            {shownPeers.map((peer) => personReply(peer.uuid, peer.content, new Date(peer.receivedAt).toISOString(), peer.sender && { ...peer.sender, name: peer.sender.name ?? peer.sender.email ?? FORMER_MEMBER.name }))}
            {shownPending.map((reply) => (
              <div key={reply.localId}>
                {personReply(reply.localId, reply.text, new Date(reply.sentAt).toISOString(), me)}
                {reply.failed && (
                  <p role="alert" className="mb-2 ml-[54px] text-xs text-destructive" data-testid="thread-reply-failed">
                    Not sent.{' '}
                    <button type="button" className="underline" onClick={() => { setReply(reply.localId, { failed: false }); reply.resend() }}>Try again</button>
                    {' · '}
                    <button type="button" className="underline" onClick={() => setPending((current) => current.filter((entry) => entry !== reply))}>Delete</button>
                  </p>
                )}
              </div>
            ))}
            {streamed && !isStreamedTextPersisted(rows, streamed) && (
              <ThreadEntry agent person={agentPerson} createdAt={new Date()} text={streamed} agentSlug={agentSlug} testId="thread-streaming" />
            )}
            {threadId && <AgentActivityIndicator sessionId={threadId} agentSlug={agentSlug} detached />}
            {threadId && requests.length > 0 && (
              <div className="px-4 pb-4" data-testid="pending-request-slot">
                <PendingRequestStack>
                  {requests.map((request) => (
                    <PendingRequestErrorBoundary key={request.key} sessionId={threadId} agentSlug={agentSlug} onDismiss={request.onComplete} itemId={request.key} kind={request.kind}>
                      {renderPendingRequest(request, { sessionId: threadId, agentSlug, readOnly: !canReply })}
                    </PendingRequestErrorBoundary>
                  ))}
                </PendingRequestStack>
              </div>
            )}
            {canReply && (isActive || (isWaitingBackground && backgroundTasks.length > 0)) && (
              <Button
                variant="ghost"
                size="sm"
                className="ml-3"
                type="button"
                data-testid="stop-button"
                disabled={interrupt.isPending}
                onClick={() => (backgroundTasks.length > 0 ? setStopDialogOpen(true) : stop('turn'))}
              >
                Stop {agentPerson.name}
              </Button>
            )}
            <StopSessionDialog
              open={stopDialogOpen}
              onOpenChange={setStopDialogOpen}
              tasks={stopDialogTasks}
              // Waiting on background work means the answer already ended: only the tasks are left to stop.
              turnInProgress={!isWaitingBackground}
              onStopTurn={() => stop('turn')}
              onStopAll={() => stop('all')}
            />
          </SessionBackgroundTasksProvider>
        </WithoutSessionTray>
        <div className="px-4">
          <TypingBubble typingUsers={typists} />
          <TypingAnnouncement typingUsers={typists} />
        </div>
        {/* The reply box follows the last reply, as in Slack, and scrolls with the thread rather than pinning to the drawer's foot. */}
        {canReply && anchorMessageUuid && (
          <ProviderErrorPlacement placement="composer" sessionId={threadId} agentSlug={agentSlug}>
            <ThreadComposer
              // The suggestion needs the agent's name: once it has loaded the composer starts over, from the same draft.
              key={agentName ? 'named' : 'unnamed'}
              agentSlug={agentSlug}
              agentName={agentName}
              parentSessionId={parentSessionId}
              anchorMessageUuid={anchorMessageUuid}
              threadId={threadId}
              suggestAgent={!threadId && anchor?.type === 'assistant'}
              agentJoined={!!thread?.agentJoined}
              onSent={(reply) => {
                setPending((current) => [...current, { ...reply, after: lastRowId }])
                engageFollow('instant')
              }}
              onDelivered={setReply}
              onFailed={(localId) => setReply(localId, { failed: true })}
              onThreadCreated={onThreadCreated}
            />
          </ProviderErrorPlacement>
        )}
      </div>
    </div>
    /* eslint-enable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions */
  )
}
