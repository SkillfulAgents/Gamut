import { appendMentions, mentionName, parseMentions, type Mention } from '../utils/mentions'
import { agentForSlug, formatChipMarker, type Chip } from './chip-marker'
import type { ChipFormat, ChipKind } from './chip-kind'

const label = (chip: Chip) => '@' + mentionName(chip.label)

export function mentionTokens(mentions: readonly Mention[], tokens = new Map<string, Chip>()) {
  for (const mention of mentions) {
    tokens.set('@' + mention.name, {
      kind: mention.kind,
      referent: mention.kind === 'user' ? mention.id : mention.slug,
      label: mention.name,
    })
  }
  return tokens
}

const mentions: ChipFormat = {
  read(text, refs) {
    const parsed = parseMentions(text)
    refs.mentions = parsed.mentions
    refs.silent = parsed.silent
    mentionTokens(parsed.mentions, refs.tokens)
    return parsed.cleanText
  },
  writer({ members, agents, silent }) {
    const tagged = new Map<string, Mention>()
    return {
      write(chip) {
        const { kind, referent, label: name } = chip
        const key = kind + ':' + referent
        if (kind === 'user') {
          const email = members?.get(referent)?.email
          tagged.set(key, { kind, id: referent, name, ...(email && { email }) })
        } else {
          const slug = agentForSlug(agents, referent)?.displaySlug ?? referent
          tagged.set(key, { kind: 'agent', slug, name })
        }
        return label(chip)
      },
      append: body => appendMentions(body, [...tagged.values()], { silent }),
    }
  },
}

export const userKind: ChipKind = {
  format: mentions,
  accepts: chip => /^[A-Za-z0-9_-]+$/.test(chip.referent),
  opensSilently: true,
  presentationString: label,
}

export const agentKind: ChipKind = {
  format: mentions,
  accepts: chip => /^[a-z0-9-]+$/.test(chip.referent),
  isBacked: (chip, { agents }) => !agents || !!agentForSlug(agents, chip.referent),
  presentationString: label,
  toDraft: (chip, agentId) => formatChipMarker({ ...chip, referent: agentId(chip.referent) }),
}
