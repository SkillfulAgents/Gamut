import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { useDraftText, useDraftsStore } from '@renderer/context/drafts-context'
import { atThreadEnd, useVisibleThreadRead } from './use-visible-thread-read'
import { useTypingReporter } from '@renderer/hooks/use-typing-reporter'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { TypingAnnouncement, TypingBubble } from '../messages/typing-bubble'
import type { ThreadModel } from '@renderer/context/thread-context'
import { useCallback, useEffect, useMemo, useRef, useLayoutEffect, useState } from 'react'
import { toast } from 'sonner'
import { cn } from '@shared/lib/utils/cn'
import type { ApiMessage } from '@shared/lib/types/api'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { THREAD_REPLY_MAX, type ThreadPerson, type ThreadReply } from '@shared/lib/session-threads/thread-schema'
import { ReplyInMain } from './reply-in-main'
import { ChatComposerBox } from '@renderer/components/messages/chat-composer-box'
import { ComposerActionButton } from '@renderer/components/messages/composer-action-button'
import { AttachmentPicker } from '@renderer/components/ui/attachment-picker'
import { useThreadReplyAttachments } from '@renderer/hooks/use-thread-reply-attachments'
import { appendAttachedFiles } from '@shared/lib/utils/attached-files'
import {
  useMarkThreadRead,
  useSendThreadReply,
  useThreadReplies,
} from '@renderer/hooks/use-session-threads'

import { useMarkSessionNotificationsRead } from '@renderer/hooks/use-notifications'
import { threadRequest, threadRequestBody, forgetDiscussion } from '@renderer/hooks/thread-request'
import { isThreadAgentMention } from '@shared/lib/session-threads/agent-mention'
import { SideChatScope } from '@renderer/context/side-chat-scope'
import { WithoutSessionTray } from '@renderer/context/session-tray-context'
import { hasThreadSource, type ThreadRow } from '@renderer/hooks/use-side-chats'
import { useMentionDirectory } from '../messages/mention-chip'
import { selectSource } from '../messages/citation-selection'
import { QuoteAction } from '../messages/quote-action'
import { NotifyOnlyHint } from '../messages/notify-only-hint'
import { chipsToAgentText, registeredChip, silentOpener } from '../messages/composer-chips'
import { CHIP_MARKER, formatChipMarker } from '@renderer/lib/chip-marker'
import { ThreadDeliveryStatus } from './thread-delivery-status'
import { ThreadAgentHistory } from './thread-agent-history'
import { ThreadEntry, UNKNOWN_PERSON } from './thread-entry'
const ignore = () => {}

export function ThreadTrayContent({
  model,
  parent,
  sourceError,
  discussionId,
  childId,
  chat,
}: {
  model: ThreadModel
  parent: ApiMessage
  sourceError?: boolean
  discussionId: string
  childId?: string
  chat?: ThreadRow
}) {
  const { agentSlug, sessionId, canReply, close, selectedThread, me } = model
  const { excerpt, reply } = model.view.kind === 'chat' ? model.view : {}
  // Each history owns its own cursor. Only page the history that sent the alert.
  const replyId = reply?.kind === 'teammate' ? reply.id : undefined
  const agentReplyId = excerpt?.messageId ?? (reply?.kind === 'agent' ? reply.id : undefined)
  const targetId = agentReplyId ?? replyId
  const parts = useMemo(() => parseUserMessageParts(parent.content.text), [parent.content.text])
  const parentPerson: ThreadPerson =
    parent.type === 'assistant'
      ? { id: agentSlug, name: model.agentName || 'Agent' }
      : (parent.sender ??
        (parts.sender ? { id: parts.sender, name: parts.sender } : me.id === 'local' ? me : UNKNOWN_PERSON))

  const summary = model.summaries.get(discussionId)
  const page = useThreadReplies(agentSlug, sessionId, summary ? discussionId : null)
  const { data, fetchPreviousPage, hasPreviousPage, isFetchingPreviousPage } = page
  const replies = useMemo(() => data ?? [], [data])
  const sendReply = useSendThreadReply(agentSlug, sessionId)

  const directory = useMentionDirectory(agentSlug)
  const chipContext = useMemo(() => ({ ...directory, agentSlug, thread: true }), [directory, agentSlug])
  const receipt = useMarkThreadRead(agentSlug, sessionId)
  const reportTyping = useTypingReporter(agentSlug, sessionId, discussionId)
  const { typingUsers } = useMessageStream(sessionId, agentSlug, ['typingUsers'])
  const typists = typingUsers.filter((person) => person.id !== me.id && person.threadId === discussionId)
  const draftKey = 'teammate:' + JSON.stringify([me.id, agentSlug, sessionId, discussionId])
  const drafts = useDraftsStore()
  const [savedDraft, setDraft] = useDraftText(draftKey)
  // Leave the suggestion out of the draft until the user actually sends it.
  const [edited, setEdited] = useState(() => !!drafts.get(draftKey))
  const replyingToAgent = !summary && !childId && hasThreadSource(parent) && parent.type === 'assistant'
  const agentChip = model.agentName
    ? formatChipMarker({ kind: 'agent', referent: agentSlug, label: model.agentName })
    : ''
  const suggested = replyingToAgent ? agentChip : ''
  const draft = savedDraft ?? (!edited && suggested ? suggested + ' ' : '')
  const files = useThreadReplyAttachments(agentSlug, sessionId, draftKey)
  const inputRef = useRef<HTMLDivElement>(null)
  const footer = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  // Held at the bottom, as a chat is, until the person scrolls up. Opening a
  // thread, and sending a reply, hold it there again. While held, anything
  // that grows the thread (replies loading, images, the drawer sliding open
  // and rewrapping the text) keeps the bottom in view.
  const pinnedRef = useRef(true)
  const scrollToEnd = useCallback(() => {
    const scroller = scrollerRef.current
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  }, [])
  const pinToEnd = useCallback(() => {
    pinnedRef.current = true
    scrollToEnd()
  }, [scrollToEnd])

  useEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content) return
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) scrollToEnd()
    })
    observer.observe(scroller)
    observer.observe(content)
    return () => observer.disconnect()
  }, [scrollToEnd])

  const latest = replies.at(-1)
  useVisibleThreadRead(scrollerRef, model.isOpen && summary?.unreadCount ? latest?.id : undefined, (throughReplyId) =>
    receipt.mutateAsync({ discussionId, throughReplyId }),
  )

  const notifications = useMarkSessionNotificationsRead()
  const agentLatest = chat?.summary.replyCount ? chat.summary.lastMessageUuid : undefined
  useVisibleThreadRead(
    scrollerRef,
    model.isOpen && (chat?.summary.unreadCount || chat?.summary.isAwaitingInput || agentReplyId) ? agentLatest : undefined,
    async (id) => {
      if (!childId) return
      if (chat?.summary.unreadCount) await model.side.read(childId, id)
      if (chat?.summary.isAwaitingInput || agentReplyId || me.id !== 'local') notifications.mutate(childId)
    },
  )
  const located = useRef<string>()
  const previousHeight = useRef<number>()
  const older = () => {
    previousHeight.current = scrollerRef.current?.scrollHeight
    pinnedRef.current = false
    void fetchPreviousPage()
  }
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || previousHeight.current === undefined || isFetchingPreviousPage) return
    scroller.scrollTop += scroller.scrollHeight - previousHeight.current
    previousHeight.current = undefined
  }, [replies, isFetchingPreviousPage])

  useEffect(() => {
    located.current = undefined
    if (!targetId) {
      pinToEnd()
      inputRef.current?.focus({ preventScroll: true })
    }
  }, [selectedThread, pinToEnd, targetId])
  useEffect(() => {
    const root = scrollerRef.current
    if (!root || !targetId || located.current === targetId) return
    pinnedRef.current = false
    function locate() {
      const target = root?.querySelector('[data-thread-target]')
      if (!target) return false
      located.current = targetId
      target.scrollIntoView({ block: 'center' })
      if (excerpt) selectSource(excerpt)
      return true
    }
    if (locate()) return
    if (replyId && data && !page.isError && !isFetchingPreviousPage) {
      if (hasPreviousPage) void fetchPreviousPage()
      else {
        located.current = targetId
        toast('Reply unavailable')
        return
      }
    }
    // The runtime loads independently of teammate pages and can finish
    // after the drawer has already rendered its human replies.
    const observer = new MutationObserver(() => {
      if (locate()) observer.disconnect()
    })
    observer.observe(root, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [
    targetId,
    excerpt,
    data,
    hasPreviousPage,
    isFetchingPreviousPage,
    fetchPreviousPage,
    page.isError,
    selectedThread,
    replyId,
  ])

  const text = draft.trim()
  const silent = !!silentOpener(text)
  // A reply can be just files; Send waits for their uploads, as the session composer does.
  const hasContent = (text.length > 0 && text !== suggested) || files.attachments.length > 0
  const canSend =
    hasContent && text.length <= THREAD_REPLY_MAX && !files.uploading && !files.failed && !sendReply.isPending

  const submitting = useRef(false)
  const send = async () => {
    if (!canSend || submitting.current) return
    submitting.current = true
    // Keep the submitted chip if a refresh or remount removes the prefill
    // before the response arrives. A later edit must survive the first send.
    const sentDraft = savedDraft ?? (text ? draft : undefined)
    if (sentDraft !== savedDraft) setDraft(sentDraft)
    const sent = new Set(files.attachments.map((a) => a.id))
    try {
      // The session agent is the recipient, not another agent to delegate to.
      // Only a fresh mention can bring the agent in. The host knows whether
      // it has already joined, even if this tab missed another person's send.
      const body = text.replace(CHIP_MARKER, (marker, kind, referent, label) => {
        const chip = registeredChip([marker, kind, referent, label])
        if (chip?.kind === 'agent' && chip.referent === agentSlug && model.agentName) return '@' + model.agentName
        return marker
      })
      const prose = body.replace(CHIP_MARKER, ' ')
      const paths = files.uploadedPaths()
      const payload = chipsToAgentText(appendAttachedFiles(body, paths), chipContext, { silent })
      const request = await threadRequest(
        draftKey,
        threadRequestBody(text, agentSlug),
        summary ? undefined : [me.id, sessionId, agentSlug, parent.id],
        paths.length ? {
          attachments: files.attachments,
          recoverInvitation: !edited && !text,
        } : undefined,
      )
      await sendReply.mutateAsync({
        discussionId,
        anchorMessageUuid: parent.id,
        requestId: request.requestId,
        recoverRequest: request.recoverRequest,
        invokeAgent: !silent && isThreadAgentMention(prose, model.agentName ?? ''),
        text: payload,
      })
      request.accepted()
      forgetDiscussion(me.id, sessionId, agentSlug, parent.id, discussionId)
      pinToEnd()
      const current = drafts.get(draftKey)
      if (current?.text === sentDraft) setEdited(false)
      drafts.update(draftKey, {
        ...(current?.text === sentDraft ? { text: undefined } : {}),
        attachments: current?.attachments?.filter((a) => !sent.has(a.id)),
      })
    } catch {
      toast.error('Could not confirm delivery. Retry to check without sending twice.')
    } finally {
      submitting.current = false
    }
  }

  // Enter sends, as in the session composer; on touch it is a new line and
  // the send button sends, so autocorrect's Return never fires a reply.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    if (window.matchMedia?.('(pointer: coarse)').matches) return
    event.preventDefault()
    void send()
  }

  function renderReply(reply: ThreadReply) {
    const parsed = parseUserMessageParts(reply.text, { liftSender: false })
    const mentions =
      reply.invokeAgent && model.agentName
        ? [...parsed.mentions, { kind: 'agent' as const, slug: agentSlug, name: model.agentName }]
        : parsed.mentions
    return (
      <div
        key={reply.id}
        data-message-id={reply.id}
        data-thread-target={reply.id === replyId ? '' : undefined}
        className={reply.id === replyId ? 'bg-muted' : undefined}
      >
        <ThreadEntry
          person={reply.sender ?? (me.id === 'local' ? me : UNKNOWN_PERSON)}
          createdAt={reply.createdAt}
          text={parsed.text}
          files={parsed.attachedFiles}
          mentions={mentions}
          citations={parsed.citations}
          agentSlug={agentSlug}
          testId="thread-reply"
        />
        {parsed.silent && <NotifyOnlyHint sent className="ml-[54px] mb-2" />}
        <ThreadDeliveryStatus
          reply={reply}
          joined={!!childId}
          retrying={sendReply.isPending}
          retry={
            canReply && (reply.sender?.id === me.id || me.id === 'local')
              ? () =>
                  sendReply.mutate(
                    {
                      discussionId,
                      anchorMessageUuid: parent.id,
                      requestId: reply.id,
                      invokeAgent: true,
                      text: reply.text,
                    },
                    { onError: () => toast.error('Could not retry. Try again.') },
                  )
              : undefined
          }
        />
      </div>
    )
  }

  const replyCount = (summary?.replyCount ?? replies.length) + (chat?.summary.replyCount ?? 0)
  return (
    <>
      {page.isLoading && (
        <p role="status" className="p-4">
          Loading…
        </p>
      )}
      {page.isError && (
        <p role="alert" className="p-4">
          Could not load replies. <button onClick={() => void page.refetch()}>Retry</button>
        </p>
      )}
      {canReply && (summary || chat) && (
        <ReplyInMain
          sessionId={sessionId}
          discussionId={discussionId}
          title={chat?.title ?? threadTitle(parts.text)}
          onShared={close}
        />
      )}
      <div
        ref={scrollerRef}
        data-testid="thread-tray"
        data-side-scroll=""
        data-active-discussion={model.isOpen && !page.isError && !page.isLoading ? discussionId : undefined}
        data-child-session={childId}
        className="min-h-0 flex-1 overflow-y-auto pt-2"
        onScroll={(event) => {
          pinnedRef.current = atThreadEnd(event.currentTarget)
        }}
      >
        <div ref={contentRef}>
          {sourceError && (
            <p role="alert" className="px-4">
              Original message unavailable.
            </p>
          )}
          {hasThreadSource(parent) && (
            <ThreadEntry
              person={parentPerson}
              agent={parent.type === 'assistant'}
              citations={parts.citations}
              createdAt={parent.createdAt}
              text={parts.text}
              files={parts.attachedFiles}
              mentions={parts.mentions}
              agentSlug={agentSlug}
              testId="thread-parent"
            />
          )}

          {replyCount > 0 && (
            <div className="mx-4 my-2 flex items-center gap-2 text-xs text-muted-foreground">
              {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
              <span className="h-px flex-1 bg-border" />
            </div>
          )}
          {hasPreviousPage && (
            <button
              type="button"
              disabled={isFetchingPreviousPage}
              className="px-4 py-1 text-xs text-primary"
              onClick={older}
            >
              Load earlier replies
            </button>
          )}
          {childId ? (
            <WithoutSessionTray allowFilePreview>
              <SideChatScope.Provider value={{ parent: sessionId, child: childId }}>
                <ThreadAgentHistory
                  discussionId={discussionId}
                  childId={childId}
                  model={model}
                  replies={replies}
                  replyId={agentReplyId}
                  renderReply={renderReply}
                />
              </SideChatScope.Provider>
            </WithoutSessionTray>
          ) : (
            replies.map(renderReply)
          )}
          <div className="px-4">
            <TypingBubble typingUsers={typists} />
            <TypingAnnouncement typingUsers={typists} />
          </div>
          {/* The reply box follows the last reply, as in Slack, and scrolls
              with the thread rather than pinning to the drawer's foot. */}
          {canReply && (
            <div ref={footer} className="px-3 pb-3 pt-2">
              <QuoteAction footer={footer} />
              {/* The session composer's box and send button, with attachments
                  and no agent model picker or voice controls. */}
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void send()
                }}
                className={cn(files.isDragOver && 'rounded-xl ring-2 ring-inset ring-primary')}
                {...files.dragHandlers}
              >
                <ChatComposerBox
                  attachments={files.attachments}
                  onRemoveAttachment={files.removeAttachment}
                  onRetryAttachment={files.retryAttachment}
                  textareaRef={inputRef}
                  onPaste={files.handlePaste}
                  value={draft}
                  onChange={(value) => {
                    setEdited(true)
                    setDraft(value)
                    if (summary) reportTyping(value)
                  }}
                  onKeyDown={onKeyDown}
                  placeholder="Reply…"
                  chipContext={chipContext}
                  rows={2}
                  autoFocus={!targetId}
                  enterKeyHint="send"
                  dataTestId="thread-reply-input"
                  // Tighter than the session composer: it sits in a narrow drawer.
                  className="rounded-xl px-2 py-2"
                  textareaClassName="max-h-40"
                  leftActions={
                    <AttachmentPicker
                      onFileSelect={files.handleFileSelect}
                      onFolderSelect={files.handleFolderSelect}
                      onRecentFileAttach={(file) => files.addFiles([{ file }])}
                      popoverAlign="start"
                      buttonClassName="h-7 w-7 shrink-0 p-0 [&_svg]:size-3.5"
                    />
                  }
                  rightActions={
                    <ComposerActionButton
                      isActive={false}
                      isWaitingBackground={false}
                      canSubmit={canSend}
                      isSending={sendReply.isPending || files.uploading}
                      isInterrupting={false}
                      onInterrupt={ignore}
                      compact
                    />
                  }
                />
              </form>
              {silent && <NotifyOnlyHint className="mt-2 px-1" />}
            </div>
          )}
        </div>
      </div>
    </>
  )
}
