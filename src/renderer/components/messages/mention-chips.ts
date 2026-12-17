import type { DOMOutputSpec } from 'prosemirror-model'
import { agentKind, userKind } from '@shared/lib/user-message/draft'
import { mentionName } from '@shared/lib/utils/mentions'
import type { Chip } from '@renderer/lib/chip-marker'
import type { ComposerChipKind, ComposerChipTrigger } from './composer-chips'
import { AgentMentionIcon, MENTION_AT_CLASS, MENTION_CHIP_CLASS } from './mention-chip'
import { offerReach, offerShare } from './mention-access-gate'
import { MentionMenu } from './mention-menu'

/** A teammate's chip is just their name; an agent's leads with its icon, drawn into the empty span. */
function renderMention(testId: string, { icon }: { icon: boolean }) {
  return (chip: Chip): DOMOutputSpec => ['span', { 'data-testid': testId, class: MENTION_CHIP_CLASS },
    ...(icon ? [['span', { 'data-chip-icon': '', 'data-chip-content': '' }] as DOMOutputSpec] : []),
    // One span for the @ and the name, so the chip's gap stays between icon and text.
    ['span', ['span', { class: MENTION_AT_CLASS }, '@'], mentionName(chip.label)],
  ]
}

/** A teammate: the referent is their user id, the label their name. */
export const userChip: ComposerChipKind = {
  ...userKind,
  render: renderMention('user-mention', { icon: false }),
  beforeSend: offerShare,
}

/** Another agent: the referent is its id, the label its name. */
export const agentChip: ComposerChipKind = {
  ...agentKind,
  render: renderMention('agent-mention', { icon: true }),
  Content: AgentMentionIcon,
  beforeSend: offerReach,
}

/** `@` picks a teammate or another agent. */
export const mentionTrigger: ComposerChipTrigger = {
  char: '@',
  available: ({ agentSlug }) => !!agentSlug,
  Picker: MentionMenu,
}
