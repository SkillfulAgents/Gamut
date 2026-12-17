import type { ComponentType, ForwardRefExoticComponent, ReactNode, RefAttributes } from 'react'
import type { DOMOutputSpec } from 'prosemirror-model'
import type { QueryClient } from '@tanstack/react-query'
import { CHIP_MARKER, CHIP_MARKER_STICKY, type Chip, type ChipContext } from '@renderer/lib/chip-marker'
import { UserMessage } from '@shared/lib/user-message'
import { draftPart, type DraftOptions } from '@shared/lib/user-message/draft'
import { chipKinds } from '@shared/lib/user-message/registry'
import { findPotentialSecrets } from '@renderer/lib/secret-detection'
import { chipViews } from './chip-views'
import { mentionTrigger } from './mention-chips'

export type { ChipAgent, ChipContext, ChipPerson } from '@renderer/lib/chip-marker'

/** What a kind's right-click menu receives. It stays mounted until it calls `onClose`. */
export interface ChipMenuProps {
  chip: Chip
  context: ChipContext
  backed: boolean
  /** Where the chip was right-clicked, in viewport pixels. */
  anchor: { x: number; y: number }
  /** Swaps the right-clicked chip for another in the draft. */
  replace: (chip: Chip) => void
  onClose: () => void
}

/** What a kind's `beforeSend` works with. */
export interface ChipSend {
  /** The agent the draft is for. */
  agentSlug: string
  /** What the composer knows, with what the checks before this one learned. */
  context: ChipContext
  /** The message only notifies: it runs no turn. */
  silent: boolean
  isAuthMode: boolean
  /** Whether the person may share the agent and set what it may reach. */
  manages: boolean
  queryClient: QueryClient
  /** Shows a dialog until it calls `done`; resolves with whether the person went ahead. */
  ask: (dialog: (done: (ok: boolean) => void) => ReactNode) => Promise<boolean>
}

// Editor behavior lives here. The shared draft kind owns its message format.
export interface ComposerChipKind {
  Sent: ComponentType<{ chip: Chip; agentSlug?: string }>
  /** Most chips become plain text in code and link labels. */
  renderInCodeAndLinks?: boolean
  /** The editor draws Content into the data-chip-content element. */
  render: (chip: Chip) => DOMOutputSpec
  Content?: ComponentType<{ chip: Chip; context: ChipContext }>
  /** Opt into keyboard selection and activation with Enter. */
  activate?: (element: HTMLElement) => void
  /** The chip's right-click menu, built on `ChipMenuAt`. Omitted, the browser's own. */
  Menu?: ComponentType<ChipMenuProps>
  /**
   * Before a draft with chips of this kind is sent, given its distinct ones:
   * may check them and ask the person something (offer access). Resolves to
   * the context to send with, or null to keep the draft.
   */
  beforeSend?: (chips: Chip[], send: ChipSend) => Promise<ChipContext | null>
}

/** What a trigger's picker receives. It shows at the caret while the query is typed. */
export interface ChipPickerProps {
  /** What was typed after the trigger character. */
  query: string
  context: ChipContext
  /** Where the trigger character sits. */
  anchor: { getBoundingClientRect: () => DOMRect }
  /** Puts the chip where the trigger and its query were. */
  onPick: (chip: Chip) => void
  /** Closes the picker until the caret leaves this trigger. */
  onDismiss: () => void
}

/** An open picker sees the editor's keys first. */
export interface ChipPickerHandle {
  /** True when the picker took the key. */
  onKeyDown: (event: KeyboardEvent) => boolean
}

/**
 * A character that, typed at the start of a line or after a space, opens a
 * picker of chips to put in its place. A new trigger is a line in
 * `COMPOSER_CHIP_TRIGGERS`; its picker can offer chips of several kinds.
 */
export interface ComposerChipTrigger {
  char: string
  /** Whether the composer has anything to pick from. */
  available: (context: ChipContext) => boolean
  Picker: ForwardRefExoticComponent<ChipPickerProps & RefAttributes<ChipPickerHandle>>
}

export const COMPOSER_CHIP_TRIGGERS: readonly ComposerChipTrigger[] = [mentionTrigger]

/** The chip a marker match stands for, or null when no registered kind accepts it. */
export function registeredChip(match: readonly string[]): Chip | null {
  return draftPart(match)?.chip ?? null
}

/** The registered chip whose marker starts at `pos`, and the marker's length. */
export function chipAt(text: string, pos = 0): { chip: Chip; length: number } | null {
  CHIP_MARKER_STICKY.lastIndex = pos
  const match = CHIP_MARKER_STICKY.exec(text)
  const chip = match && registeredChip(match)
  return chip ? { chip, length: match[0].length } : null
}

export function isChipBacked(chip: Chip, context: ChipContext): boolean {
  return chipKinds.get(chip.kind)?.isBacked?.(chip, context) ?? true
}

export function inspectComposerDraft(text: string) {
  const potentialSecrets = findPotentialSecrets(text)
  const plainText = UserMessage.fromDraft(text).present((excerpt, name, marker, start) => {
    for (const match of findPotentialSecrets(excerpt, { literal: true })) {
      const end = start + marker.length
      potentialSecrets.push({ id: start + ':' + end + ':' + match.start, start, end, value: match.value, chip: { marker, name } })
    }
  })
  potentialSecrets.sort((a, b) => a.start - b.start)
  return { plainText, potentialSecrets }
}

/** The registered chips in a draft, in order. */
export function chipsIn(text: string): Chip[] {
  return [...text.matchAll(CHIP_MARKER)].flatMap((match) => registeredChip(match) ?? [])
}

/** The chip a draft opens on, when its kind makes the draft only notify (`opensSilently`). */
export function silentOpener(text: string): Chip | null {
  const opening = chipAt(text.trimStart())?.chip
  return opening && chipKinds.get(opening.kind)?.opensSilently ? opening : null
}

/**
 * Runs each kind's `beforeSend` on the draft's chips of that kind, in
 * registration order, each with the context the one before resolved
 * to. Null when one of them kept the draft.
 */
export async function checkBeforeSend(text: string, send: ChipSend): Promise<ChipContext | null> {
  const chips = [...new Map(chipsIn(text).map((chip) => [`${chip.kind}:${chip.referent}`, chip])).values()]
  let context: ChipContext | null = send.context
  for (const [name, kind] of chipViews) {
    const own = chips.filter((chip) => chip.kind === name)
    if (!kind.beforeSend || own.length === 0) continue
    context = await kind.beforeSend(own, { ...send, context })
    if (!context) return null
  }
  return context
}

export function chipsToAgentText(text: string, context: ChipContext, options?: DraftOptions) {
  return UserMessage.fromDraft(text, options).toAgentText(context)
}

export { escapeRegExp } from '@shared/lib/user-message/inline-parts'

export function draftFromAgentText(text: string, agentId: (slug: string) => string) {
  return UserMessage.fromAgentText(text).toDraft(agentId)
}
