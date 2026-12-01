/**
 * Frames, for browser_frame: what the page embeds and how to select it, and
 * what the selected one is.
 *
 * agent-browser 0.45 selects a frame by CSS selector or by the ref of its
 * `Iframe` line, cross-origin ones included (upstream #2737), and `eval`,
 * `wait`, `find` and the selector commands then act inside it (#2738). The
 * snapshot reads into frames on its own, so a field's ref works without
 * selecting anything; selecting is for what refs do not reach: a script, a
 * wait for a selector, the frame's text. Mining theme 11: agents that
 * believed a frame "not inspectable" spent ~170 calls; one inventory with
 * the commands that work would have ended it.
 */
import type { IframeInfo } from './page-observer'

/** A frame of the page, by what browser_frame takes. */
export interface FrameEntry {
  /** The ref of its `Iframe` line in the page's tree, when it has one. */
  ref: string | null
  /** Its name as the tree prints it (accessible name, else title, else name attribute). */
  title: string
  host: string
  sameOrigin: boolean
}

/**
 * The `Iframe` lines of a tree: their refs and names, and whether each is
 * inside another frame (the snapshot reads into frames, so a frame's own
 * frames are lines under its line).
 */
export function treeFrameRefs(tree: string): Array<{ ref: string; title: string; nested: boolean }> {
  const out: Array<{ ref: string; title: string; nested: boolean }> = []
  // The indents of the Iframe lines whose subtree the walk is in.
  const open: number[] = []
  for (const line of tree.split('\n')) {
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    while (open.length > 0 && indent <= open[open.length - 1]) open.pop()
    const m = /^\s*- iframe(?: "((?:[^"\\]|\\.)*)")?[^\n]*?\bref=(e\d+)/i.exec(line)
    if (!m) continue
    out.push({ ref: m[2], title: (m[1] ?? '').replace(/\\(.)/g, '$1').trim(), nested: open.length > 0 })
    open.push(indent)
  }
  return out
}

/**
 * Pairs of indexes into `a` and `b` that are the same item, both lists being
 * in one order: the longest run of equal names, and between two such pairs
 * the items of gaps of one length, in order.
 */
function alignInOrder(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length
  const m = b.length
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const matches: Array<[number, number]> = []
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { matches.push([i, j]); i++; j++ } else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++
    else j++
  }
  const pairs: Array<[number, number]> = []
  let pi = 0
  let pj = 0
  for (const [mi, mj] of [...matches, [n, m] as [number, number]]) {
    if (mi - pi === mj - pj) for (let k = 0; k < mi - pi; k++) pairs.push([pi + k, pj + k])
    if (mi < n) pairs.push([mi, mj])
    pi = mi + 1
    pj = mj + 1
  }
  return pairs
}

/**
 * The page's frames: the visible ones the observer lists (top frame), each
 * with the ref of its tree line, and the tree's other top-level frames, which
 * have a ref and no more (review of #2262: an unnamed srcdoc editor was left
 * out). A name one frame and one line have pairs them wherever each list has
 * it; the rest (unnamed frames, names several share) pair in document order,
 * which both lists follow.
 */
export function frameInventory(iframes: IframeInfo[], tree: string): FrameEntry[] {
  const lines = treeFrameRefs(tree).filter(l => !l.nested)
  const names = iframes.map(f => f.title.trim())
  const lineNames = lines.map(l => l.title)
  const count = (list: string[], name: string) => list.filter(x => x === name).length
  const lineOf = new Map<number, number>()
  names.forEach((name, i) => {
    if (name && count(names, name) === 1 && count(lineNames, name) === 1) lineOf.set(i, lineNames.indexOf(name))
  })
  const restFrames = names.map((_, i) => i).filter(i => !lineOf.has(i))
  const pairedLines = new Set(lineOf.values())
  const restLines = lines.map((_, j) => j).filter(j => !pairedLines.has(j))
  for (const [x, y] of alignInOrder(restFrames.map(i => names[i]), restLines.map(j => lineNames[j]))) {
    lineOf.set(restFrames[x], restLines[y])
    pairedLines.add(restLines[y])
  }
  const entries: FrameEntry[] = []
  iframes.forEach((f, i) => {
    const j = lineOf.get(i)
    // An unnamed frame with no address and no tree line: nothing tells it apart or selects it.
    if (j === undefined && !f.host && !names[i]) return
    entries.push({ ref: j === undefined ? null : lines[j].ref, title: names[i] || (j === undefined ? '' : lines[j].title), host: f.host, sameOrigin: f.sameOrigin })
  })
  lines.forEach((l, j) => {
    if (!pairedLines.has(j)) entries.push({ ref: l.ref, title: l.title, host: '', sameOrigin: false })
  })
  return entries
}

/** The inventory as the agent reads it: one line per frame, with what selects it. */
export function formatFrameInventory(entries: FrameEntry[], selected: string | null): string {
  if (entries.length === 0) {
    return selected
      ? `Frame ${selected} is selected. The page shows no other frames.`
      : 'The page shows no frames.'
  }
  const lines = entries.slice(0, 20).map(f => {
    const name = f.title ? JSON.stringify(f.title.slice(0, 80)) : 'unnamed'
    const where = f.host ? ` (${f.host}${f.sameOrigin ? '' : ', cross-origin'})` : ''
    const how = f.ref ? ` — browser_frame("@${f.ref}")` : ''
    return `- ${name}${where}${how}`
  })
  const more = entries.length > 20 ? `\n… ${entries.length - 20} more` : ''
  const head = selected ? `Frame ${selected} is selected; the page's frames:` : `Frames on the page (${entries.length}):`
  return `${head}\n${lines.join('\n')}${more}`
}

/**
 * The selected frame's address and title, read inside it; null on the top
 * frame. Cut to what the agent is shown, so the answer fits the CLI's output
 * however long the address: a data: URL of an embedded preview ran past it
 * (review of #2262).
 */
export const FRAME_INFO_SCRIPT =
  '(window.top === window ? null : JSON.stringify({u:String(location.href).slice(0,2048),t:String(document.title||"").slice(0,300)}))'

export interface SelectedFrame {
  /** What the agent selected it with: refs and selectors, outermost first. */
  target: string
  /** Null when the frame did not answer the read: it is still the one selected. */
  url: string | null
  title: string | null
}

/** FRAME_INFO_SCRIPT's answer as the CLI prints it, or null (the top frame, or no answer). */
export function parseFrameInfo(stdout: string, target: string): SelectedFrame | null {
  try {
    const outer: unknown = JSON.parse(stdout.trim())
    if (typeof outer !== 'string') return null
    const inner = JSON.parse(outer) as { u?: unknown; t?: unknown }
    if (typeof inner.u !== 'string') return null
    return { target, url: inner.u, title: typeof inner.t === 'string' ? inner.t : '' }
  } catch {
    return null
  }
}

/**
 * A frame's address as the agent is shown it: origin and path. Embedded
 * frames carry their parent's state in the query and fragment (a Stripe card
 * frame's URL runs to ~500 characters of parameters), which says nothing
 * about which frame it is.
 */
export function frameUrlShown(url: string): string {
  try {
    const u = new URL(url)
    // about:srcdoc, about:blank, data: and blob: frames have no origin to show.
    if (u.origin === 'null') return url.length > 120 ? `${url.slice(0, 119)}…` : url
    const path = u.pathname.length > 100 ? `${u.pathname.slice(0, 99)}…` : u.pathname
    return `${u.origin}${path}${u.search || u.hash ? '?…' : ''}`
  } catch {
    return url.length > 120 ? `${url.slice(0, 119)}…` : url
  }
}

/** The status line's frame part: where the selected frame is. */
export function formatFrameLine(frame: SelectedFrame, refCount: number | null): string {
  const facts = frame.url === null
    ? ['address and title not read']
    : [frameUrlShown(frame.url), frame.title ? JSON.stringify(frame.title.slice(0, 120)) : 'untitled']
  if (refCount !== null) facts.push(`${refCount} ref${refCount === 1 ? '' : 's'}`)
  return `[frame] ${facts.join(' · ')} — selected with browser_frame (${frame.target}); browser_frame("main") returns to the page`
}
