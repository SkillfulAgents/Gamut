import { copyTextToClipboard } from '@renderer/lib/clipboard'
import { formatChipMarker, type Chip } from '@shared/lib/user-message/chip-marker'
import { InlinePart } from '@shared/lib/user-message/inline-parts'
import { chipAt } from '@shared/lib/user-message/draft'

// Clipboard events support custom formats on both copy and paste. An async
// ClipboardItem with a "web …" format isn't exposed by a normal paste event.
const CHIP_FORMAT = 'application/x-gamut-chips'

interface MessageCopy {
  text: string
  html: string
  markers: string[]
}

function readChip(marker: string) {
  const part = chipAt(marker)
  return part?.length === marker.length ? new InlinePart(part.chip) : null
}

/** Only the app-specific format carries identities. Other editors see ordinary
 * inline text, even when they prefer HTML. Markers never contain whitespace. */
function prepareCopy(root: HTMLElement, plain?: string): MessageCopy {
  const markers: string[] = []
  for (const node of root.querySelectorAll<HTMLElement>('[data-chip]')) {
    const marker = node.dataset.chip!
    const part = readChip(marker)
    if (!part) {
      node.replaceWith(node.textContent ?? '')
      continue
    }
    const span = document.createElement('span')
    if (node.dataset.pmSlice) span.dataset.pmSlice = node.dataset.pmSlice
    span.dataset.gamutChip = String(markers.length)
    span.textContent = part.clipboardText
    markers.push(marker)
    node.replaceWith(span)
  }
  return { text: plain ?? readableText(root), html: root.innerHTML, markers }
}

function readableText(root: HTMLElement) {
  const copy = root.cloneNode(true) as HTMLElement
  // A chip's visual margin also separates words when no space was typed.
  for (const span of copy.querySelectorAll('[data-gamut-chip]')) {
    if (/^[\p{L}\p{N}]/u.test(span.nextSibling?.textContent ?? '')) span.after(' ')
  }
  for (const br of copy.querySelectorAll('br')) br.replaceWith('\n')
  for (const block of copy.querySelectorAll('p,li,pre,h1,h2,h3,h4,h5,h6,tr')) block.append('\n')
  for (const cell of copy.querySelectorAll('td:not(:last-child),th:not(:last-child)')) cell.append('\t')
  return (copy.textContent ?? '').replace(/\n{3,}/g, '\n\n').trimEnd()
}

/** Restore only complete, registered markers paired with their own visible
 * labels. A stripped or stale custom format leaves ordinary readable HTML. */
export function restoreClipboardChips(html: string, data: Pick<DataTransfer, 'getData'> | null) {
  if (!html.includes('data-gamut-chip')) return html
  const payload = data?.getData(CHIP_FORMAT)
  if (!payload) return html
  const template = document.createElement('template')
  template.innerHTML = html
  const markers = payload.split('\n')
  const spans = template.content.querySelectorAll<HTMLElement>('span[data-gamut-chip]')
  if (spans.length !== markers.length) return html
  for (const [index, span] of spans.entries()) {
    const marker = markers[index]
    const part = readChip(marker)
    if (!part || span.dataset.gamutChip !== String(index) || span.textContent !== part.clipboardText) return html
    span.dataset.chip = marker
  }
  return template.innerHTML
}

function write(data: DataTransfer, copy: MessageCopy) {
  data.clearData()
  data.setData('text/plain', copy.text)
  data.setData('text/html', copy.html)
  if (!copy.markers.length) return
  try {
    data.setData(CHIP_FORMAT, copy.markers.join('\n'))
  } catch {
    // Some clipboard implementations accept only the two public formats.
  }
}

/** A menu action needs the same synchronous clipboard event as Cmd+C. */
export async function copyMessage(copy: MessageCopy) {
  let wrote = false
  function onCopy(event: ClipboardEvent) {
    if (!event.clipboardData) return
    event.preventDefault()
    event.stopImmediatePropagation()
    write(event.clipboardData, copy)
    wrote = true
  }
  document.addEventListener('copy', onCopy, true)
  try {
    document.execCommand?.('copy')
  } catch {
    // The engine may only allow the async plain-text API.
  } finally {
    document.removeEventListener('copy', onCopy, true)
  }
  if (!wrote) await copyTextToClipboard(copy.text)
}

export function copyChip(chip: Chip) {
  const root = document.createElement('div')
  const span = document.createElement('span')
  span.dataset.chip = formatChipMarker(chip)
  root.append(span)
  return copyMessage(prepareCopy(root))
}

/** ProseMirror has already serialized the selection and its open list/mark
 * boundaries. Replace only the chip atoms, leaving ordinary copies alone. */
export function copyComposerChips(data: DataTransfer, dom: HTMLElement, text: string) {
  write(data, prepareCopy(dom, text))
}

const richFormatting = 'strong,b,em,i,s,del,code,pre,a,h1,h2,h3,h4,h5,h6,ul,ol,li,blockquote,table,thead,tbody,tr,td,th,hr'
const formatting = 'p,br,' + richFormatting

export function selectedMessageRange(bubble: HTMLElement) {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  return range.intersectsNode(bubble) ? range.cloneRange() : null
}

/** Work on the already rendered Markdown. This keeps per-send references and
 * emphasis without copying buttons, avatars, internal URLs or styling.
 * `source` is the plain text of a whole message: its Markdown, which keeps the
 * list numbers, fences and links that the rendered text has no words for. */
export function serializeMessageCopy(bubble: HTMLElement, range: Range | null, source?: string) {
  if (!bubble.querySelector('[data-chip],' + richFormatting)) return null
  if (range && !bubble.contains(range.commonAncestorContainer)) return null
  const root = document.createElement('div')
  if (range) {
    root.append(range.cloneContents())
    // Selecting part of a label should never expand it to a whole mention.
    const selected = Array.from(bubble.querySelectorAll('[data-chip]')).filter(el => range.intersectsNode(el))
    if (selected.length === 1 && selected[0].contains(range.commonAncestorContainer)
      && selected[0].textContent === range.toString()) {
      root.replaceChildren(selected[0].cloneNode(true))
    } else {
      root.querySelectorAll('[data-chip]').forEach((chip, index) => {
        if (chip.textContent !== selected[index]?.textContent) chip.replaceWith(chip.textContent ?? '')
      })
    }
    // cloneContents omits marks shared by both ends of a selection.
    let parent = range.commonAncestorContainer
    while (parent !== bubble && parent.parentNode) {
      if (parent instanceof HTMLElement && parent.matches(formatting)) {
        const mark = parent.cloneNode(false) as HTMLElement
        mark.append(...root.childNodes)
        root.append(mark)
      }
      parent = parent.parentNode
    }
  } else {
    root.append(...Array.from(bubble.childNodes, node => node.cloneNode(true)))
  }

  // A command is a separate flex item on screen, but inline in a draft.
  for (const prefix of root.querySelectorAll('[data-clipboard-prefix]')) {
    const first = prefix.nextElementSibling?.querySelector('p')
    if (first) first.prepend(prefix, ' ')
    else prefix.after(' ')
  }
  for (const el of root.querySelectorAll('*')) {
    if (el.hasAttribute('data-chip')) continue
    if (el.matches('button,svg,script,style,iframe,[aria-hidden="true"]')) {
      el.remove()
    } else if (!el.matches(formatting)) {
      el.replaceWith(...el.childNodes)
    } else {
      for (const attr of el.getAttributeNames()) {
        if (attr === 'href' && /^(https?:|mailto:)/i.test(el.getAttribute(attr)!)) continue
        if (attr === 'start' && el.tagName === 'OL') continue
        el.removeAttribute(attr)
      }
    }
  }
  const copy = prepareCopy(root, range ? undefined : source)
  return copy.text ? copy : null
}

export function copyMessageSelection(event: React.ClipboardEvent<HTMLElement>) {
  const range = selectedMessageRange(event.currentTarget)
  if (!range) return
  const copy = serializeMessageCopy(event.currentTarget, range)
  if (!copy) return
  event.preventDefault()
  write(event.clipboardData, copy)
}
