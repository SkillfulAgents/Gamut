import type { AgentAvatar } from '@shared/lib/types/agent-avatar'

/** Someone who can open the agent. */
export interface ChipPerson {
  id: string
  name: string
  email?: string
  image?: string | null
  avatarColor?: string | null
}

/** Another agent, as the agents tools know it. */
export interface ChipAgent {
  slug: string
  displaySlug: string
  name: string
  avatar?: AgentAvatar | null
}

/** What the composer knows about its agent, for kinds whose referent can go away. */
export interface ChipContext {
  /** The agent the draft is for. */
  agentSlug?: string
  /** Env vars of the agent's saved secrets; undefined until they load. */
  secretEnvVars?: ReadonlySet<string>
  /** The people who can open the agent, by user id; undefined outside auth mode or until they load. */
  members?: ReadonlyMap<string, ChipPerson>
  /** The agents the viewer can see, by slug; undefined until they load. */
  agents?: ReadonlyMap<string, ChipAgent>
}

/** An agent by any slug the agents tools accept: its id, or a display slug ending in it. */
export function agentForSlug(agents: ReadonlyMap<string, ChipAgent> | undefined, slug: string): ChipAgent | undefined {
  return agents?.get(slug) ?? agents?.get(slug.slice(slug.lastIndexOf('-') + 1))
}

/**
 * A composer chip as the draft stores it: `[[kind:referent|label]]`, with the
 * label URI-encoded so neither part holds brackets, pipes, or whitespace. The
 * Markdown serializer escapes `[` in typed text, so an unescaped marker in a
 * draft was written by a chip.
 */
export interface Chip {
  kind: string
  referent: string
  label: string
}

const CHIP_MARKER_SOURCE = String.raw`\[\[([a-z][a-z0-9_-]*):([^|[\]\s]+)\|([^|[\]\s]+)\]\]`

export const CHIP_MARKER = new RegExp(CHIP_MARKER_SOURCE, 'g')
export const CHIP_MARKER_STICKY = new RegExp(CHIP_MARKER_SOURCE, 'y')

export function formatChipMarker({ kind, referent, label }: Chip): string {
  return `[[${kind}:${referent}|${encodeURIComponent(label.toWellFormed())}]]`
}

/** The chip a `CHIP_MARKER` match spells, or null when its label does not decode. */
export function chipFromMatch(match: readonly string[]): Chip | null {
  try {
    return { kind: match[1], referent: match[2], label: decodeURIComponent(match[3]) }
  } catch {
    return null
  }
}
