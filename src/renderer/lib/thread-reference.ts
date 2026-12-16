import { referenceRequest, type ThreadReferenceRequest } from '@shared/lib/utils/side-chat-reference'
import type { Chip } from './chip-marker'

export const threadReferent = /^live\.[a-fA-F0-9-]{36}$/

export function threadChip(ref: ThreadReferenceRequest, label: string): Chip {
  return { kind: 'side-chat', label, referent: 'live.' + ref.discussionId }
}

export function readThreadChip(chip: Chip) {
  if (chip.kind !== 'side-chat' || !threadReferent.test(chip.referent)) return
  const parsed = referenceRequest.safeParse({ version: 2, discussionId: chip.referent.slice('live.'.length) })
  return parsed.success ? parsed.data : undefined
}
