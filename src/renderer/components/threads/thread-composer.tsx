import { useCallback, useEffect, useMemo, useRef } from 'react'
import { ArrowUp, Loader2 } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { Button } from '@renderer/components/ui/button'
import { AttachmentPicker } from '@renderer/components/ui/attachment-picker'
import { MountChoiceDialog } from '@renderer/components/ui/mount-choice-dialog'
import { UploadError } from '@renderer/components/ui/upload-error'
import { ChatComposerBox } from '@renderer/components/messages/chat-composer-box'
import { chipsIn, draftFromAgentText, registeredChip, silentOpener, type ChipContext } from '@renderer/components/messages/composer-chips'
import { agentForSlug } from '@renderer/components/messages/mention-chip'
import { NotifyOnlyHint } from '@renderer/components/messages/notify-only-hint'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { useIsOnline } from '@renderer/context/connectivity-context'
import { appendToSessionDraft, sessionDraftKey, useDraftsStore } from '@renderer/context/drafts-context'
import { useUser } from '@renderer/context/user-context'
import { useMessageComposer } from '@renderer/hooks/use-message-composer'
import { useSendMessage, useUploadFile, useUploadFolder } from '@renderer/hooks/use-messages'
import { useRuntimeStatus } from '@renderer/hooks/use-runtime-status'
import { useCreateThread } from '@renderer/hooks/use-session-threads'
import { apiFetch } from '@renderer/lib/api'
import { CHIP_MARKER, formatChipMarker, type Chip } from '@renderer/lib/chip-marker'
import { isSubmitEnter } from '@renderer/lib/enter-key'

/** A reply as the drawer shows it the moment it is sent, before any request. */
export interface SentThreadReply {
  /** Names the entry until the server's `uuid` does. */
  localId: string
  /** What was sent, as the transcript will hold it. */
  text: string
  sentAt: number
  /** Sends it again, after it failed. */
  resend: () => void
}

interface ThreadComposerProps {
  agentSlug: string
  /** Undefined until the agent has loaded; no agent is suggested before then. */
  agentName: string | undefined
  parentSessionId: string
  anchorMessageUuid: string
  /** The child session. Null until the first reply creates it. */
  threadId: string | null
  /** A new thread on one of the agent's own messages: the reply starts addressed to the agent. */
  suggestAgent: boolean
  /** The agent has been asked something in this thread, so a plain reply reaches it. */
  agentJoined: boolean
  onSent: (reply: SentThreadReply) => void
  /** The server took it: `uuid` is the transcript row it becomes, `queued` whether it joined a running turn. */
  onDelivered: (localId: string, delivered: { uuid: string; queued: boolean }) => void
  /** It did not go. The entry stays, to be sent again or removed: the reply box may hold the next reply by now. */
  onFailed: (localId: string) => void
  onThreadCreated: (threadId: string) => void
}

/** The thread's own agent, by whichever slug the chip names it. */
function isThreadAgent(chip: Chip | null, agentSlug: string, agents: ChipContext['agents']): boolean {
  if (chip?.kind !== 'agent') return false
  if (chip.referent === agentSlug) return true
  const own = agentForSlug(agents, agentSlug)
  return !!own && agentForSlug(agents, chip.referent)?.slug === own.slug
}

/**
 * The reply box of a thread: the session composer's editor, chips, attachments
 * and Enter rule, in a compact frame with no model picker and no voice.
 *
 * It decides who a reply reaches, and says so with the ordinary send's
 * `shouldQuery`. Until the agent has joined the thread, a reply reaches it
 * only when it carries the agent's chip; after that every plain reply does.
 * A reply that opens on a teammate is for that teammate, whatever else it
 * mentions. A reply that does not reach the agent still joins the transcript,
 * so the agent reads it with its next turn.
 */
export function ThreadComposer({
  agentSlug, agentName, parentSessionId, anchorMessageUuid, threadId, suggestAgent, agentJoined,
  onSent, onDelivered, onFailed, onThreadCreated,
}: ThreadComposerProps) {
  const { isAuthMode } = useUser()
  const isOffline = !useIsOnline()
  const { data: runtimeStatus, isPending: isRuntimePending } = useRuntimeStatus()
  const isRuntimeReady = isRuntimePending || runtimeStatus?.runtimeReadiness?.status === 'READY'
  const { track } = useAnalyticsTracking()
  const drafts = useDraftsStore()
  // A new thread's draft is kept by the message it is on, so closing the drawer and choosing Reply again restores it.
  const newThreadDraftId = `thread:${parentSessionId}:${anchorMessageUuid}`
  const draftKey = sessionDraftKey(threadId ?? newThreadDraftId)

  const sendMessage = useSendMessage()
  const createThread = useCreateThread()
  const uploadFile = useUploadFile()
  const uploadFolder = useUploadFolder()
  // The thread the replies go to: created by the first of them, and by no other.
  const sendsTo = useRef(threadId)
  if (threadId) sendsTo.current = threadId
  // The agent takes plain replies: the thread list says so, or this window asked it in before the list caught up.
  const agentTakesReplies = useRef(agentJoined)
  if (agentJoined) agentTakesReplies.current = true
  // Replies leave one at a time, in the order written. The reply box never waits for them,
  // and they go on leaving after the drawer has moved on from this thread.
  const outbox = useRef<Promise<void>>(Promise.resolve())
  const onShow = useRef(true)
  useEffect(() => {
    onShow.current = true
    return () => { onShow.current = false }
  }, [])
  const send = (localId: string, content: string, toAgent: 'asked' | 'unless-opted-out' | 'never') => {
    outbox.current = outbox.current.then(async () => {
      // Decided as it leaves: the reply before it may have been the one that asked the agent in.
      const askedAgent = toAgent === 'asked' || (toAgent === 'unless-opted-out' && agentTakesReplies.current)
      try {
        const isNewThread = !sendsTo.current
        const sentTo = sendsTo.current ??= (await createThread.mutateAsync({ agentSlug, parentSessionId, anchorMessageUuid })).id
        if (isNewThread) onThreadCreated(sentTo)
        const result = await sendMessage.mutateAsync({ sessionId: sentTo, agentSlug, content, ...(askedAgent ? {} : { shouldQuery: false }) })
        if (askedAgent) agentTakesReplies.current = true
        onDelivered(localId, { uuid: result.uuid, queued: result.queued })
        track('message_sent', {
          origin: 'user', input_mode: 'text',
          session_id: sentTo, credential_source: result.credentialSource ?? 'unknown',
          notify_only: !askedAgent,
        })
      } catch {
        // The mutation's own error toast says why, in the server's words. With no entry
        // left to offer it again, the reply goes back to the thread's draft.
        if (onShow.current) onFailed(localId)
        else appendToSessionDraft(drafts, sendsTo.current ?? newThreadDraftId, draftFromAgentText(content.trim(), (slug) => slug), { prepend: true })
      }
    })
  }

  const suggested = suggestAgent && agentName ? formatChipMarker({ kind: 'agent', referent: agentSlug, label: agentName }) : ''
  // Read once, as the composer reads its draft: the suggestion stands in only for a draft that was never touched.
  const initialMessage = useRef(
    suggested && !drafts.get(draftKey)?.text && !drafts.get(draftKey)?.threadMentionDismissed ? `${suggested} ` : undefined,
  ).current

  // The agents the composer's chips know, for the callbacks it is itself built from.
  const agentsRef = useRef<ChipContext['agents']>(undefined)
  const composer = useMessageComposer({
    agentSlug,
    uploadFile: useCallback(
      ({ file, onProgress, signal, stallMs }) => uploadFile.mutateAsync({ sessionId: threadId ?? undefined, agentSlug, file, onProgress, signal, stallMs }),
      [uploadFile, threadId, agentSlug],
    ),
    uploadFolder: useCallback(
      ({ sourcePath }) => uploadFolder.mutateAsync({ sessionId: threadId ?? undefined, agentSlug, sourcePath }),
      [uploadFolder, threadId, agentSlug],
    ),
    // To the agent its own chip is not another agent to call: it reads as its name, and tags no one.
    toOutgoingText: useCallback((content: string) => content.replace(CHIP_MARKER, (marker: string, kind: string, referent: string, label: string) => {
      const chip = registeredChip([marker, kind, referent, label])
      return isThreadAgent(chip, agentSlug, agentsRef.current) ? `@${chip!.label}` : marker
    }), [agentSlug]),
    // Resolves at once: the entry shows before any request, and the reply box is free for the next reply.
    onSubmit: async (content, { silent, text }) => {
      // Structural: the agent's chip is in the draft. Its name typed as text addresses no one.
      const addressesAgent = chipsIn(text).some((chip) => isThreadAgent(chip, agentSlug, agentsRef.current))
      const toAgent = silent ? 'never' : addressesAgent ? 'asked' : 'unless-opted-out'
      const localId = crypto.randomUUID()
      onSent({ localId, text: content, sentAt: Date.now(), resend: () => send(localId, content, toAgent) })
      drafts.update(draftKey, { threadMentionDismissed: undefined })
      send(localId, content, toAgent)
    },
    submitDisabled: isOffline || !isRuntimeReady,
    draftKey,
    initialMessage,
    silentSends: true,
  })
  agentsRef.current = composer.chipContext.agents
  const chipContext = useMemo(() => ({ ...composer.chipContext, thread: true }), [composer.chipContext])

  // The suggestion alone says nothing yet.
  const canSend = composer.canSubmit && !(suggested && composer.message.trim() === suggested)
  const notifiesOnly = !!silentOpener(composer.message)

  const lastTypingReport = useRef(0)
  const handleChange = (value: string) => {
    composer.setMessage(value)
    // Clearing the reply clears the suggestion on purpose: it stays cleared for this draft.
    if (suggested) drafts.update(draftKey, { threadMentionDismissed: value ? undefined : true })
    // The others in a shared thread see who is typing, as in the main chat and at its pace.
    if (threadId && isAuthMode && value && Date.now() - lastTypingReport.current > 3000) {
      lastTypingReport.current = Date.now()
      apiFetch(`/api/agents/${agentSlug}/sessions/${threadId}/typing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {})
    }
  }
  const submit = (event: Pick<React.FormEvent, 'preventDefault'>) => {
    event.preventDefault()
    if (canSend) void composer.handleSubmit(event)
  }

  return (
    <div className="px-3 pb-3 pt-2">
      <form onSubmit={submit} className={cn(composer.isDragOver && 'rounded-xl ring-2 ring-inset ring-primary')} {...composer.dragHandlers}>
        <MountChoiceDialog open={composer.mountDialog.open} onChoice={composer.mountDialog.onChoice} folderName={composer.mountDialog.folderName} />
        {composer.chipDialog}
        <ChatComposerBox
          secureSecrets={{
            agentSlug,
            potentialSecrets: composer.potentialSecrets,
            onDismiss: composer.dismissPotentialSecret,
            onSecure: composer.securePotentialSecret,
          }}
          attachments={composer.attachments}
          onRemoveAttachment={composer.removeAttachment}
          onRetryAttachment={composer.retryAttachment}
          onPaste={composer.handlePaste}
          value={composer.message}
          onChange={handleChange}
          onKeyDown={(event) => { if (isSubmitEnter(event)) submit(event) }}
          placeholder="Reply…"
          chipContext={chipContext}
          rows={2}
          autoFocus
          enterKeyHint="send"
          dataTestId="thread-reply-input"
          // Tighter than the session composer: it sits in a narrow drawer.
          className="rounded-xl px-2 py-2"
          textareaClassName="max-h-40"
          leftActions={
            <AttachmentPicker
              onFileSelect={composer.handleFileSelect}
              onFolderSelect={composer.handleFolderSelect}
              onRecentFileAttach={(file) => composer.addFiles([{ file }])}
              popoverAlign="start"
              buttonClassName="h-7 w-7 shrink-0 p-0 [&_svg]:size-3.5"
            />
          }
          rightActions={
            <Button
              type="submit"
              size="icon"
              className="ml-1.5 h-7 w-7 [&_svg]:size-3.5"
              disabled={!canSend || composer.isUploading}
              aria-label="Send reply"
              title="Send reply"
              data-testid="thread-send-button"
            >
              {composer.isUploading ? <Loader2 className="animate-spin" /> : <ArrowUp />}
            </Button>
          }
          footer={<UploadError error={composer.uploadError} onDismiss={composer.clearUploadError} className="mt-2" />}
        />
      </form>
      {notifiesOnly && <NotifyOnlyHint className="mt-2 px-1" />}
    </div>
  )
}
