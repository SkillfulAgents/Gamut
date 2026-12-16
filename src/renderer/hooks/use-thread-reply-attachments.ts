import { useLayoutEffect } from 'react'
import { useDraftsStore } from '@renderer/context/drafts-context'
import { useUploadFile, useUploadFolder } from './use-messages'
import { useComposerAttachments } from './use-composer-attachments'

export function useThreadReplyAttachments(agentSlug: string, sessionId: string, draftKey: string) {
  const drafts = useDraftsStore()
  const file = useUploadFile()
  const folder = useUploadFolder()
  const attachments = useComposerAttachments({
    draftKey,
    agentSlug,
    uploadFile: (args) => file.mutateAsync({ ...args, sessionId, agentSlug }),
    uploadFolder: (args) => folder.mutateAsync({ ...args, sessionId, agentSlug }),
  })

  const { attachmentsRef, removeAttachment } = attachments
  useLayoutEffect(() => {
    // A send can finish after this drawer has been closed and reopened. Its
    // callback updates the shared draft, but its old queue is no longer mounted.
    // Reconcile removals only, leaving new uploads and their previews intact.
    let kept = drafts.get(draftKey)?.attachments
    return drafts.subscribe(draftKey, () => {
      const before = kept
      kept = drafts.get(draftKey)?.attachments
      if (!before || before === kept || before.length <= (kept?.length ?? 0)) return
      const surviving = new Set(kept?.map((chip) => chip.id))
      for (const { id } of before) {
        if (!surviving.has(id) && attachmentsRef.current.some((a) => a.id === id)) removeAttachment(id)
      }
    })
  }, [draftKey, drafts, attachmentsRef, removeAttachment])

  return attachments
}
