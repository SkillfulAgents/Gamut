import { isSystemMessageText } from '../utils/system-message'

const INTERRUPT_MARKER = '[Request interrupted by user'

/** The CLI's stop marker, a user turn that ends the one it interrupted. */
export function isInterruptMarkerText(text: string): boolean {
  return text.startsWith(INTERRUPT_MARKER)
}

/**
 * A user turn no person wrote: a system notice or the stop marker. The request
 * the sign-in form sends is not one, since the person asked for it there.
 */
export function isNoticeText(text: string): boolean {
  return isSystemMessageText(text) || isInterruptMarkerText(text)
}
