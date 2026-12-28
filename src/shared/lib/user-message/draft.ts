import { appendAttachedFiles, appendMountedFolders } from '../utils/attached-files'
import { appendComputerUseNote } from '../utils/computer-use-note'
import { appendDashboardCommentContext } from '../utils/dashboard-comment'
import { appendDictationNote } from '../utils/dictation-note'
import type { ChipKind } from './chip-kind'
import { chipFormats, chipKinds } from './registry'
import { CHIP_MARKER, CHIP_MARKER_STICKY, chipFromMatch, type Chip, type ChipContext } from './chip-marker'

export interface DraftOptions {
  silent?: boolean
  /** The session the draft is sent into, so a kind can tell its own conversation from another. */
  sessionId?: string
  dictated?: boolean
  computerUse?: { screenshotName?: string }
  attachedFiles?: string[]
  mountedFolders?: { containerPath: string; hostPath: string }[]
  dashboardContext?: string
  messageSuffix?: string
}

export function draftPart(match: readonly string[]) {
  const chip = chipFromMatch(match)
  if (!chip) return null
  const kind = chipKinds.get(chip.kind)
  return kind?.accepts(chip) ? { chip, kind } : null
}

/** The registered chip whose marker starts at `pos`, and the marker's length. */
export function chipAt(text: string, pos = 0): { chip: Chip; length: number } | null {
  CHIP_MARKER_STICKY.lastIndex = pos
  const match = CHIP_MARKER_STICKY.exec(text)
  const chip = match && draftPart(match)?.chip
  return chip ? { chip, length: match[0].length } : null
}

function withNotes(text: string, { dictated, computerUse }: DraftOptions) {
  const message = dictated ? appendDictationNote(text) : text
  return computerUse ? appendComputerUseNote(message, computerUse.screenshotName) : message
}

function withAttachments(text: string, { mountedFolders, attachedFiles, dashboardContext }: DraftOptions) {
  let body = dashboardContext ? appendDashboardCommentContext(text, dashboardContext) : text
  if (mountedFolders?.length) body = appendMountedFolders(body, mountedFolders)
  return appendAttachedFiles(body, attachedFiles ?? [])
}

/** Already-authored text, e.g. dashboard comments, must never be scanned for draft chips. */
export function formatUserMessage(text: string, options: DraftOptions) {
  return withNotes(withAttachments(text, options), options)
}

export class MessageDraft {
  constructor(readonly raw: string, private readonly options: DraftOptions) {}

  /** Preserve the paths of completed uploads if delivery fails. */
  get editableText() {
    return withAttachments(this.raw, this.options)
  }

  private mapChips(render: (kind: ChipKind, chip: Chip, marker: string, start: number) => string) {
    return this.raw.replace(CHIP_MARKER, (marker, kind, referent, label, start: number) => {
      const part = draftPart([marker, kind, referent, label])
      return part ? render(part.kind, part.chip, marker, start) : marker
    })
  }

  get presentationString() {
    return this.present()
  }

  present(onLiteral?: (text: string, name: string, marker: string, start: number) => void) {
    return this.mapChips((kind, chip, marker, start) => {
      if (kind.literal) onLiteral?.(kind.literal.text(chip), kind.literal.name, marker, start)
      return kind.presentationString(chip)
    })
  }

  toAgentText(context: ChipContext) {
    const { messageSuffix, silent, sessionId } = this.options
    const authoredText = () => this.editableText + (messageSuffix ?? '')
    const writers = new Map(chipFormats.map(format => [format, format.writer({ ...context, silent, sessionId, authoredText })]))
    const text = this.mapChips((kind, chip, marker) => {
      if (kind.isBacked?.(chip, context) === false) return marker
      return writers.get(kind.format)!.write(chip)
    })
    let body = withAttachments(text, this.options)
    if (messageSuffix) body += '\n\n' + messageSuffix
    for (const writer of [...writers.values()].reverse()) {
      if (writer.append) body = writer.append(body)
    }
    return withNotes(body, this.options)
  }
}
