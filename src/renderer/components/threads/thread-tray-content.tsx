import { isSubmitEnter } from '@renderer/lib/enter-key'
import { Button } from '@renderer/components/ui/button'
import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { useDraftText, useDraftsStore } from '@renderer/context/drafts-context'
import { useVisibleThreadRead } from './use-visible-thread-read'
import { useTypingReporter } from '@renderer/hooks/use-typing-reporter'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { TypingAnnouncement, TypingBubble } from '../messages/typing-bubble'
import type { ThreadModel } from '@renderer/context/thread-context'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  ThreadReplyRejected,
  uncertainThreadDelivery,
  useThreadReplies,
} from '@renderer/hooks/use-session-threads'

import { threadRequest, threadRequestBody, forgetDiscussion } from '@renderer/hooks/thread-request'
import { isThreadAgentMention } from '@shared/lib/session-threads/agent-mention'
import { SideChatScope } from '@renderer/context/side-chat-scope'
import { useStickToBottom } from '../messages/use-stick-to-bottom'
import { hasThreadSource } from '@renderer/hooks/use-side-chats'
import { useComposerChips } from '@renderer/hooks/use-composer-chips'
import { useComposerSecrets } from '@renderer/hooks/use-composer-secrets'
import { QuoteAction } from '../messages/quote-action'
import { NotifyOnlyHint } from '../messages/notify-only-hint'
import { chipsToAgentText, registeredChip, silentOpener } from '../messages/composer-chips'
import { CHIP_MARKER, formatChipMarker } from '@renderer/lib/chip-marker'
import { ThreadDeliveryStatus } from './thread-delivery-status'
import { ThreadHistory } from './thread-agent-history'
import { ThreadEntry, UNKNOWN_PERSON } from './thread-entry'
const ignore = () => {}

export function ThreadTrayContent({
  model,
  parent,
  sourceError,
  discussionId,
  childId,
}: {
  model: ThreadModel
  parent: ApiMessage
  sourceError?: boolean
  discussionId: string
  childId?: string
}) {
  const { agentSlug, sessionId, canReply, close, selectedThread, me } = model
  const { excerpt, reply } = model.view.kind === 'chat' ? model.view : {}
  const replyId = reply?.kind === 'teammate' ? reply.id : undefined
  const targetId = excerpt?.messageId ?? reply?.id
  const parts = useMemo(() => parseUserMessageParts(parent.content.text), [parent.content.text])
  const parentPerson: ThreadPerson =
    parent.type === 'assistant'
      ? { id: agentSlug, name: model.agentName || 'Agent' }
      : (parent.sender ??
        (parts.sender ? { id: parts.sender, name: parts.sender } : me.id === 'local' ? me : UNKNOWN_PERSON))

  const summary = model.summaries.get(discussionId)
  const page = useThreadReplies(agentSlug, sessionId, summary ? discussionId : null)
  const replies = page.data ?? []
  const sendReply = useSendThreadReply(agentSlug, sessionId)

  const chips = useComposerChips(agentSlug)
  const chipContext = useMemo(() => ({ ...chips.context, thread: true }), [chips.context])
  const receipt = useMarkThreadRead(agentSlug, sessionId)
  const reportTyping = useTypingReporter(agentSlug, sessionId, discussionId)
  const { typingUsers } = useMessageStream(sessionId, agentSlug, ['typingUsers'])
  const typists = typingUsers.filter((person) => person.id !== me.id && person.discussionId === discussionId)
  const draftKey = 'teammate:' + JSON.stringify([me.id, agentSlug, sessionId, discussionId])
  const drafts = useDraftsStore()
  const [savedDraft, setDraft] = useDraftText(draftKey)
  // Leave the suggestion out of the draft until the user actually sends it.
  const [edited, setEdited] = useState(() => !!savedDraft || !!drafts.get(draftKey)?.threadMentionDismissed)
  const replyingToAgent = !summary && !childId && hasThreadSource(parent) && parent.type === 'assistant'
  const agentChip = model.agentName
    ? formatChipMarker({ kind: 'agent', referent: agentSlug, label: model.agentName })
    : ''
  const suggested = replyingToAgent ? agentChip : ''
  const draft = savedDraft ?? (!edited && suggested ? suggested + ' ' : '')
  const updateDraftText = useCallback((update: (current: string) => string) => {
    const current = drafts.get(draftKey)?.text ?? ''
    const next = update(current)
    if (next !== current) setDraft(next)
  }, [drafts, draftKey, setDraft])
  const secrets = useComposerSecrets(draft, updateDraftText)
  const files = useThreadReplyAttachments(agentSlug, sessionId, draftKey)
  const inputRef = useRef<HTMLDivElement>(null)
  const footer = useRef<HTMLDivElement>(null)
  const follow = useStickToBottom({ readingRowSelector: '[data-message-id]' })
  const { scrollRef: scrollerRef, engageFollow } = follow

  const latest = replies.at(-1)
  useVisibleThreadRead(scrollerRef, model.isOpen && summary && summary.unreadCount > (summary.agentUnreadCount ?? 0) ? latest?.id : undefined, (throughReplyId) =>
    receipt.mutateAsync({ discussionId, cursor: { throughReplyId } }),
  )

  useEffect(() => {
    if (!targetId) {
      engageFollow('instant')
      inputRef.current?.focus({ preventScroll: true })
    }
  }, [selectedThread, engageFollow, targetId])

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
    let attempted = false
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
      const checked = await chips.check(body, { silent })
      if (!checked) return
      const payload = chipsToAgentText(appendAttachedFiles(body, paths), { ...checked, thread: true }, { silent })
      const request = await threadRequest(
        draftKey,
        threadRequestBody(text, agentSlug),
        summary ? undefined : [me.id, sessionId, agentSlug, parent.id],
        paths.length ? {
          attachments: files.attachments,
          recoverInvitation: !edited && !text,
        } : undefined,
      )
      attempted = true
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
      engageFollow('instant')
      const current = drafts.get(draftKey)
      if (current?.text === sentDraft) setEdited(false)
      drafts.update(draftKey, {
        ...(current?.text === sentDraft ? { text: undefined, threadMentionDismissed: undefined } : {}),
        attachments: current?.attachments?.filter((a) => !sent.has(a.id)),
      })
    } catch (error) {
      if (error instanceof ThreadReplyRejected) toast.error(error.message)
      else toast.error(attempted ? uncertainThreadDelivery : 'Could not prepare this reply. Try again.')
    } finally {
      submitting.current = false
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (!isSubmitEnter(event)) return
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
            canReply && (reply.sender?.id === me.id || (!reply.sender && me.id === 'local'))
              ? () =>
                  sendReply.mutate(
                    {
                      discussionId,
                      anchorMessageUuid: parent.id,
                      requestId: reply.id,
                      ...(reply.invocationStatus === 'failed' ? { invokeAgent: true } : { checkOnly: true as const }),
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

  const replyCount = summary?.replyCount ?? replies.length
  return (
    <>
      {page.isLoading && (
        <p role="status" className="p-4">
          Loading…
        </p>
      )}
      {page.isError && (
        <p role="alert" className="p-4">
          Could not load replies. <Button type="button" variant="link" size="sm" onClick={() => void page.refetch()}>Retry</Button>
        </p>
      )}
      {canReply && summary && (
        <ReplyInMain
          sessionId={sessionId}
          discussionId={discussionId}
          title={summary.name ?? threadTitle(parts.text)}
          onShared={close}
        />
      )}
      {/* A keyboard-scrollable region, like the main message list. */}
      {/* eslint-disable jsx-a11y/no-noninteractive-tabindex */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        ref={scrollerRef}
        data-testid="thread-tray"
        data-side-scroll=""
        data-active-discussion={model.isOpen && !page.isError && !page.isLoading ? discussionId : undefined}
        data-child-session={childId}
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
          <SideChatScope.Provider value={childId ? { parent: sessionId, child: childId } : null}>
            <ThreadHistory
              discussionId={discussionId}
              childId={childId}
              model={model}
              page={page}
              follow={follow}
              renderReply={renderReply}
            />
          </SideChatScope.Provider>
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
                {chips.dialog}
                <ChatComposerBox
                  secureSecrets={{
                    agentSlug,
                    potentialSecrets: secrets.potentialSecrets,
                    onDismiss: secrets.dismissPotentialSecret,
                    onSecure: secrets.securePotentialSecret,
                  }}
                  attachments={files.attachments}
                  onRemoveAttachment={files.removeAttachment}
                  onRetryAttachment={files.retryAttachment}
                  textareaRef={inputRef}
                  onPaste={files.handlePaste}
                  value={draft}
                  onChange={(value) => {
                    setEdited(true)
                    drafts.update(draftKey, { text: value, threadMentionDismissed: replyingToAgent && !value ? true : undefined })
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
      {/* eslint-enable jsx-a11y/no-noninteractive-tabindex */}
    </>
  )
}
