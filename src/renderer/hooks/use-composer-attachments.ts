import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { useDraftsStore } from '@renderer/context/drafts-context'
import { attachmentStatus, type Attachment } from '@renderer/components/messages/attachment-preview'
import { filesFromClipboard, type FolderGroup } from '@renderer/lib/file-utils'
import { useAttachments } from './use-attachments'
import { useUploadQueue, type UploadQueueOptions } from './use-upload-queue'

interface Options extends Pick<UploadQueueOptions, 'agentSlug' | 'uploadFile' | 'uploadFolder'> {
  draftKey?: string
  released?: RefObject<boolean>
  onFoldersReceived?: (folders: FolderGroup[]) => void
}

/** The session and thread composers share the queue and the draft's upload
 * state. A remount adopts completed uploads and restarts interrupted ones. */
export function useComposerAttachments({ draftKey, released, onFoldersReceived, ...options }: Options) {
  const drafts = useDraftsStore()
  const attachmentsRef = useRef<Attachment[]>([])
  const queueRef = useRef<ReturnType<typeof useUploadQueue> | null>(null)
  const chips = useAttachments({
    onFoldersReceived,
    initialAttachments: draftKey ? drafts.get(draftKey)?.attachments : undefined,
    onAttachmentsAdded: (added) => {
      for (const a of added) if (a.type === 'file' || a.type === 'folder') queueRef.current?.enqueue(a)
    },
  })
  const { attachments, addFiles } = chips
  attachmentsRef.current = attachments
  const queue = useUploadQueue({
    ...options,
    attachmentsRef,
    updateAttachment: chips.updateAttachment,
    removeAttachment: chips.removeAttachment,
    clearAttachments: chips.clearAttachments,
  })
  queueRef.current = queue

  const { adopt, enqueue, requeueAll } = queue
  useEffect(() => {
    for (const chip of attachmentsRef.current) {
      if ((chip.type === 'file' || chip.type === 'folder') && !adopt(chip)) enqueue(chip)
    }
  }, [adopt, enqueue])

  const { agentSlug } = options
  const previousSlug = useRef(agentSlug)
  useEffect(() => {
    if (previousSlug.current === agentSlug) return
    previousSlug.current = agentSlug
    requeueAll()
  }, [agentSlug, requeueAll])

  // At mount the draft is already authoritative. Later writes include upload
  // progress, and the first session's key may change under a mounted composer.
  const mounted = useRef(false)
  useEffect(() => {
    if (mounted.current && draftKey && !released?.current) drafts.update(draftKey, { attachments })
    mounted.current = true
  }, [attachments, draftKey, drafts, released])

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLElement>) => {
      const pasted = filesFromClipboard(event.clipboardData)
      if (!pasted.length) return
      event.preventDefault()
      addFiles(pasted.map((file) => ({ file })))
    },
    [addFiles],
  )

  const uploading = attachments.some((a) => {
    const status = attachmentStatus(a)
    return status === 'queued' || status === 'uploading'
  })

  function uploadedPaths() {
    return attachmentsRef.current.flatMap((a) => {
      if (a.type !== 'file' && a.type !== 'folder') return []
      const done = a.upload?.path ? a.upload : queue.pathFor(a.id)
      return done?.path && done.agentSlug === agentSlug ? [done.path] : []
    })
  }

  return {
    ...chips,
    attachmentsRef,
    queue,
    removeAttachment: queue.remove,
    retryAttachment: queue.retry,
    clearAttachments: queue.clear,
    handlePaste,
    uploadedPaths,
    uploading,
    failed: attachments.some((a) => a.type !== 'mount' && !!a.error),
  }
}
