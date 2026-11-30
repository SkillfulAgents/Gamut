/**
 * Commit verification for browser_select (browser-tools audit P0 #4).
 *
 * Since agent-browser 0.44 `select` checks its target first: it refuses one
 * that is not a <select> or a role=combobox/listbox element, a disabled one,
 * and a value no option has or several have, each with a code (upstream
 * #2687). On a combobox or listbox it opens the widget and clicks the
 * matching role=option (#2592). On a native <select> it sets the option and
 * dispatches `change`, and answers "✓ Done" whatever the page keeps: a
 * React-controlled select can revert the value after the ack (probe P2:
 * 'Selected "US"' followed by value="" with 245 options). So a native
 * select's value is read back after a settle delay and judged. A combobox
 * or listbox has no value of its own to read (a Radix trigger's `get value`
 * is ""): there the CLI's answer and the action's effect are what is known.
 *
 * The read-back is `get value`, i.e. the option's VALUE, while the agent may
 * have asked by visible LABEL ("requested California, element value is still
 * CA" was reported as not committed; mining theme 24). So when the value is
 * not itself the request, the route reads the target's own option list with
 * `get html @ref` — a read the CLI resolves against the same ref as the
 * select and the value read — and judges by the rule the request used
 * (judgeSelectCommit). Whether the target is a native select at all is read
 * the same way BEFORE the select: a <select> has <option>s inside it, a
 * combobox or listbox widget has none, and a change handler can empty a
 * select's list afterwards (review of #2261: an emptied select was answered
 * as a widget). No page script is involved: a page-wide search can be
 * satisfied by a sibling dropdown, focus can be redirected by an onfocus
 * handler, and elementFromPoint returns whichever control covers the
 * target — all three verified the wrong element in review.
 */

export const SELECT_COMMIT_SETTLE_MS = 300

/**
 * For a dropdown the CLI refuses as not a select, combobox or listbox (a
 * div-built menu without those roles), or whose popup showed no options.
 */
export const CUSTOM_DROPDOWN_RECIPE =
  'For a dropdown without select/combobox/listbox roles: browser_click the trigger (its result lists the options that appeared, with refs), ' +
  'type into the popup\'s filter input if it has one, click the option\'s ref, and check that click\'s result for the committed state.'

/** The CLI's own advice for an ambiguous value, in browser_select's terms. */
const CLI_BY_ADVICE = /Pass --by value to match option values or --by label to match visible labels\./
const CLI_BY_VALUE_ADVICE = /pass --by value with the option value\./

/**
 * The agent's text for a select the CLI refused: its message, with the
 * advice naming CLI flags put in the tool's terms, and the click recipe for
 * a target that is no select, combobox or listbox.
 */
export function selectRefusalText(cliText: string): string {
  const text = cliText
    .replace(CLI_BY_ADVICE, 'Pass by: "value" to match option values or by: "label" to match visible labels.')
    .replace(CLI_BY_VALUE_ADVICE, 'pass by: "value" with the option value.')
  return /not_editable: select target is not a <select> or a role=combobox\/listbox element|no visible role=option elements were found/.test(text)
    ? `${text}\n${CUSTOM_DROPDOWN_RECIPE}`
    : text
}

export type SelectJudgement =
  | { ok: true; committed: string }
  | { ok: false; reason: string }

export interface SelectOption { value: string; label: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

/**
 * Tokenize a start tag's attributes from `src[i]` (just after the tag
 * name) to its closing `>`. Walks the text character by character so a
 * quoted value can contain `>`, `=`, or text that looks like another
 * attribute (review: `title="Search label='California'"` was read as a
 * label attribute by a regex). The first occurrence of a name wins, as in
 * the DOM. Returns the attributes and the index just past `>`.
 */
function parseAttributes(src: string, i: number): { attrs: Record<string, string>; end: number } {
  const attrs: Record<string, string> = {}
  const n = src.length
  while (i < n) {
    while (i < n && /[\s/]/.test(src[i])) i++
    if (i >= n) break
    if (src[i] === '>') return { attrs, end: i + 1 }
    let j = i
    while (j < n && !/[\s=>/]/.test(src[j])) j++
    const name = src.slice(i, j).toLowerCase()
    i = j
    while (i < n && /\s/.test(src[i])) i++
    let value = ''
    if (src[i] === '=') {
      i++
      while (i < n && /\s/.test(src[i])) i++
      const q = src[i]
      if (q === '"' || q === "'") {
        const close = src.indexOf(q, i + 1)
        value = close === -1 ? src.slice(i + 1) : src.slice(i + 1, close)
        i = close === -1 ? n : close + 1
      } else {
        j = i
        while (j < n && !/[\s>]/.test(src[j])) j++
        value = src.slice(i, j)
        i = j
      }
    }
    if (name && !(name in attrs)) attrs[name] = decodeEntities(value)
  }
  return { attrs, end: n }
}

/** Index of the next `<option`, `<optgroup`, `</optgroup`, `</select` or `</option` tag at or after `from`. */
function nextOptionBoundary(src: string, from: number): number {
  const re = /<\/?(option|optgroup|select)\b/gi
  re.lastIndex = from
  const m = re.exec(src)
  return m ? m.index : src.length
}

/**
 * The options of a <select>, from its innerHTML as `get html @ref` returns
 * it. `label` follows the DOM's option.label: the label attribute when
 * present, else the text; `value` follows option.value: the value attribute
 * when present, else the text. Tags are tokenized, not regex-matched, and
 * an option's text ends at the next option/optgroup/select tag, so the
 * `</option>` HTML lets authors omit is not required.
 */
export function parseSelectOptions(html: string): SelectOption[] {
  const out: SelectOption[] = []
  // Option-shaped text that is not an option: comments, and the inert
  // contents of <template>/<script>/<style> (review: a commented-out
  // <option> verified a selection that was never available).
  const live = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(template|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  const open = /<option\b/gi
  let m: RegExpExecArray | null
  while ((m = open.exec(live)) !== null) {
    const { attrs, end } = parseAttributes(live, m.index + '<option'.length)
    const stop = nextOptionBoundary(live, end)
    const text = decodeEntities(live.slice(end, stop).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
    out.push({ value: 'value' in attrs ? attrs.value : text, label: ('label' in attrs ? attrs.label : text).trim() })
    open.lastIndex = Math.max(end, stop)
  }
  return out
}

/**
 * Does the target's option holding `value` carry the requested label? Read
 * from the target's own option list, so a sibling dropdown, a redirected
 * focus or a covering control cannot answer for it.
 */
export function targetOptionMatches(options: SelectOption[], requested: string, value: string): boolean {
  const want = requested.trim()
  // The read-back value names an option only when every option carrying
  // that value has the same label: with duplicate values (California and
  // New York both "0") the value does not say which is selected, so the
  // verification is unknown, not a match.
  const holders = options.filter(o => o.value === value)
  return holders.length > 0 && holders.every(o => o.label === want)
}

export type SelectBy = 'value' | 'label'

/**
 * Judge whether a native <select> committed the requested option, by the
 * rule the request used: `by: "value"` the option's value, `by: "label"` its
 * visible label, neither one or the other (what the CLI matches then).
 * `after` is the element's value read back after the select (null: the read
 * failed), `before` the value read before it, and `options` its option list
 * read back afterwards (null: not read, or the read failed), needed only
 * when the read-back value is not itself the request.
 *
 * Anything that does not match is not the request: a page that put the old
 * value back, picked another option (one whose label is the requested value
 * included) or emptied the list.
 */
export function judgeSelectCommit(
  requested: string,
  by: SelectBy | undefined,
  before: string | null,
  after: string | null,
  options: SelectOption[] | null,
): SelectJudgement {
  if (after === null) {
    // A failed `get value` has many causes (navigation, detached ref, a
    // connection drop, an element with no value property). None is known
    // here, so none is named.
    return {
      ok: false,
      reason:
        `select reported success but the element's value could not be read back afterwards, so the selection is unverified.`,
    }
  }
  const valueMatches = by !== 'label' && after === requested
  const labelMatches = by !== 'value' && options !== null && targetOptionMatches(options, requested, after)
  if (valueMatches || labelMatches) {
    return { ok: true, committed: after }
  }
  if (by !== 'value' && options === null) {
    return {
      ok: false,
      reason:
        `select reported success but the element's options could not be read back afterwards, so whether its value "${after}" is the requested option is unverified.`,
    }
  }
  const asked = by === 'value' ? `value "${requested}"` : by === 'label' ? `label "${requested}"` : `"${requested}"`
  if (options !== null && options.length === 0) {
    return {
      ok: false,
      reason: `select reported success but the element has no options afterwards (its value is "${after}"; requested ${asked}).`,
    }
  }
  if (before !== null && after === before) {
    return {
      ok: false,
      reason: `select reported success but the element's value did not change (still "${after}"; requested ${asked}).`,
    }
  }
  const holder = options?.find(o => o.value === after)
  return {
    ok: false,
    reason: `select reported success but the element's value is "${after}" afterwards${holder ? ` (the option labeled "${holder.label}")` : ''}; requested ${asked}.`,
  }
}
