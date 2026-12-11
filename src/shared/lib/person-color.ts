import { z } from 'zod'
import type { AgentAvatarColor } from '@shared/lib/types/agent-avatar'

/**
 * The colors a person can have, in the order they are handed out to new
 * accounts. Each names a colourway of the agent orb palette, so faces and orbs
 * read as one set. The first eight are easy to tell apart; the last four are
 * darker or quieter partners of earlier ones (Forest of Green, Cobalt of Blue,
 * Brown of Rust, and Grey), so a small team never gets two that look alike.
 *
 * Stored in `user.avatar_color`. Never remove or rename a key that a row may
 * hold: an unknown stored value is drawn as `DEFAULT_PERSON_COLOR`.
 */
export const PERSON_COLORS = [
  'tonal-blue', 'tonal-orange', 'tonal-green', 'tonal-pink',
  'tonal-purple', 'tonal-teal', 'tonal-brown', 'tonal-red',
  'tonal-forest', 'tonal-cobalt', 'tonal-chocolate', 'tonal-grey',
] as const satisfies readonly AgentAvatarColor[]

export const personColorSchema = z.enum(PERSON_COLORS)
export type PersonColor = z.infer<typeof personColorSchema>

/**
 * The column's default, and what a person with no account is drawn in (a
 * directory person not invited yet, a message whose sender is unknown). It is
 * the last color handed out, so few accounts are given it on purpose.
 */
export const DEFAULT_PERSON_COLOR: PersonColor = 'tonal-grey'

/** The color to draw for a value read from the database or the wire. */
export function personColorOf(value: unknown): PersonColor {
  const parsed = personColorSchema.safeParse(value)
  return parsed.success ? parsed.data : DEFAULT_PERSON_COLOR
}
