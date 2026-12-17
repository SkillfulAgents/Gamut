import { appendAttachedFiles, appendMountedFolders } from '../utils/attached-files'
import { appendComputerUseNote } from '../utils/computer-use-note'
import { appendDashboardCommentContext } from '../utils/dashboard-comment'
import { appendDictationNote } from '../utils/dictation-note'
import { appendMentions, mentionName, type Mention } from '../utils/mentions'
import { agentForSlug, CHIP_MARKER, chipFromMatch, type Chip, type ChipContext } from './chip-marker'

export interface DraftOptions {
  silent?: boolean
  dictated?: boolean
  computerUse?: { screenshotName?: string }
  attachedFiles?: string[]
  mountedFolders?: { containerPath: string; hostPath: string }[]
  dashboardContext?: string
  messageSuffix?: string
}

// Each send gets its own collector. A kind can contribute both inline text and
// metadata that has to be written once, after all the inline parts are known.
class SendWriter {
  readonly mentions = new Map<string, Mention>()

  mention(chip: Chip, mention: Mention) {
    this.mentions.set(chip.kind + ':' + chip.referent, mention)
    return '@' + mentionName(mention.name)
  }

  finish(body: string, options: DraftOptions) {
    const message = appendMentions(body, [...this.mentions.values()], options)
    const dictated = options.dictated ? appendDictationNote(message) : message
    return options.computerUse ? appendComputerUseNote(dictated, options.computerUse.screenshotName) : dictated
  }
}

export interface DraftKind {
  kind: string
  referent: RegExp
  opensSilently?: boolean
  isBacked?: (chip: Chip, context: ChipContext) => boolean
  presentationString: (chip: Chip) => string
  toAgentText: (chip: Chip, context: ChipContext, writer: SendWriter) => string
}

const keyReference = (chip: Chip) => '[Key saved to .env - ' + chip.referent + ']'
const mentionLabel = (chip: Chip) => '@' + mentionName(chip.label)

export const secretKind: DraftKind = {
  kind: 'secret',
  referent: /^[A-Z0-9_]+$/,
  isBacked: (chip, { secretEnvVars }) => !secretEnvVars || secretEnvVars.has(chip.referent),
  presentationString: keyReference,
  toAgentText: keyReference,
}

export const userKind: DraftKind = {
  kind: 'user',
  referent: /^[A-Za-z0-9_-]+$/,
  opensSilently: true,
  presentationString: mentionLabel,
  toAgentText(chip, { members }, writer) {
    const email = members?.get(chip.referent)?.email
    return writer.mention(chip, { kind: 'user', id: chip.referent, name: chip.label, ...(email && { email }) })
  },
}

export const agentKind: DraftKind = {
  kind: 'agent',
  referent: /^[a-z0-9-]+$/,
  isBacked: (chip, { agents }) => !agents || !!agentForSlug(agents, chip.referent),
  presentationString: mentionLabel,
  toAgentText(chip, { agents }, writer) {
    const slug = agentForSlug(agents, chip.referent)?.displaySlug ?? chip.referent
    return writer.mention(chip, { kind: 'agent', slug, name: chip.label })
  },
}

const kinds = new Map([secretKind, userKind, agentKind].map(kind => [kind.kind, kind]))

export function draftPart(match: readonly string[]) {
  const chip = chipFromMatch(match)
  if (!chip) return null
  const kind = kinds.get(chip.kind)
  if (!kind?.referent.test(chip.referent)) return null
  return { chip, kind }
}

function withAttachments(text: string, { mountedFolders, attachedFiles, dashboardContext }: DraftOptions) {
  let body = dashboardContext ? appendDashboardCommentContext(text, dashboardContext) : text
  if (mountedFolders?.length) body = appendMountedFolders(body, mountedFolders)
  return appendAttachedFiles(body, attachedFiles ?? [])
}

/** Already-authored text, e.g. dashboard comments, must never be scanned for draft chips. */
export function formatUserMessage(text: string, options: DraftOptions) {
  return new SendWriter().finish(withAttachments(text, options), options)
}

export class MessageDraft {
  constructor(readonly raw: string, private readonly options: DraftOptions) {}

  /** Preserve the paths of completed uploads if delivery fails. */
  get editableText() {
    return withAttachments(this.raw, this.options)
  }

  private mapChips(render: (kind: DraftKind, chip: Chip, marker: string, start: number) => string) {
    return this.raw.replace(CHIP_MARKER, (marker, kind, referent, label, start: number) => {
      const part = draftPart([marker, kind, referent, label])
      return part ? render(part.kind, part.chip, marker, start) : marker
    })
  }

  get presentationString() {
    return this.mapChips((kind, chip) => kind.presentationString(chip))
  }

  toAgentText(context: ChipContext) {
    const writer = new SendWriter()
    const text = this.mapChips((kind, chip, marker) => {
      if (kind.isBacked?.(chip, context) === false) return marker
      return kind.toAgentText(chip, context, writer)
    })
    const body = withAttachments(text, this.options)
    const { messageSuffix } = this.options
    return writer.finish(messageSuffix ? body + '\n\n' + messageSuffix : body, this.options)
  }
}
