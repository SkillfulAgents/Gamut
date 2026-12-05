import { composerText } from './markdown-composer-editor'

/** The reactions on an agent reply's items, and the meaning each one writes into the draft. */
export const REACTIONS = [
  { emoji: '👍', meaning: 'Yes / agreed' },
  { emoji: '👎', meaning: 'No / disagree' },
  { emoji: '🤔', meaning: 'Expand on this' },
  { emoji: '❓', meaning: 'Explain this more' },
] as const

export type Reaction = (typeof REACTIONS)[number]

/** Marks the element whose paragraphs and list items take reactions. */
export const REACTIONS_ROOT = 'data-reactions'
/** On the hover hint: the index of the item it sits on, among the root's items. */
export const REACTION_HINT_ITEM = 'data-reaction-item'

const ITEMS = 'p, li'
const NESTED = 'ul, ol, pre, table, img, h1, h2, h3, h4, h5, h6'
const QUOTE_LENGTH = 80

/** The elements whose change under the pointer can change which item it is on. */
export const ITEM_OR_NESTED = `${ITEMS}, ${NESTED}`

export function reactionItems(root: Element): Element[] {
  return Array.from(root.querySelectorAll(ITEMS))
}

/**
 * The paragraph or list item an element is in, when it is inside the reactions
 * root and has words of its own. A press on a list, code, a table, an image or a
 * heading nested in an item is not on the item.
 */
export function itemAt(el: Element, root: Element): Element | null {
  const item = el.closest(ITEMS)
  if (!item || !root.contains(item)) return null
  const nested = el.closest(NESTED)
  if (nested && item.contains(nested)) return null
  return itemText(item) ? item : null
}

/** An item's own words: what is nested in it (a list, code, a table, a heading) is not part of it. */
export function itemText(item: Element): string {
  const own = item.cloneNode(true)
  if (!(own instanceof Element)) return ''
  for (const nested of own.querySelectorAll(NESTED)) nested.remove()
  return (own.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** Set on the item a menu was opened on, so it stays marked while the menu is open. */
export const REACTION_TARGET = 'data-reaction-target'

/** The item a menu event is aimed at, with its text, or null when it is not on one. The hint names its item. */
export function reactionTarget(target: EventTarget | null): { item: Element; text: string } | null {
  if (!(target instanceof Element)) return null
  const root = target.closest(`[${REACTIONS_ROOT}]`)
  if (!root) return null
  const hint = target.closest(`[${REACTION_HINT_ITEM}]`)
  const item = hint ? reactionItems(root)[Number(hint.getAttribute(REACTION_HINT_ITEM))] : itemAt(target, root)
  return item ? { item, text: itemText(item) } : null
}

function quoteOf(text: string): string {
  const chars = Array.from(text)
  return chars.length > QUOTE_LENGTH ? `${chars.slice(0, QUOTE_LENGTH - 1).join('').trimEnd()}…` : text
}

/** The draft line a reaction adds: `🤔 Expand on this: "the item"`. */
export function reactionLine({ emoji, meaning }: Reaction, text: string): string {
  return composerText(`${emoji} ${meaning}: "${quoteOf(text)}"`)
}

/** The draft line Reply adds, for the person's words after the arrow. */
export function replyLine(text: string): string {
  return composerText(`"${quoteOf(text)}" ->`)
}
