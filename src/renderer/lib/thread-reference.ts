import { referenceRequest, type ThreadReferenceRequest } from '@shared/lib/utils/side-chat-reference'
import type { Chip } from './chip-marker'

// Keep the first two fields readable for drafts saved before timestamped cards.
export const threadReferent = /^[a-zA-Z0-9_-]+:[a-fA-F0-9-]{36}(?::(?:agent|teammate):\d{13})?$/

export function threadChip(ref: ThreadReferenceRequest, label: string): Chip {
  const fields = [ref.childId, ref.throughMessageUuid]
  if (ref.attachedAt) fields.push(ref.kind ?? 'agent', String(Date.parse(ref.attachedAt)))
  return { kind: 'side-chat', label, referent: fields.join(':') }
}

export function readThreadChip(chip: Chip) {
  if (chip.kind !== 'side-chat' || !threadReferent.test(chip.referent)) return
  const [childId, throughMessageUuid, kind, time] = chip.referent.split(':')
  const parsed = referenceRequest.safeParse({
    version: 1,
    childId,
    throughMessageUuid,
    kind,
    attachedAt: time ? new Date(Number(time)).toISOString() : undefined,
  })
  return parsed.success ? parsed.data : undefined
}
