/**
 * Per-endpoint delivery filters: CEL expressions over the request envelope.
 * A port of the platform proxy's filter (apps/proxy/src/webhooks/filter.ts),
 * with the same library, limits and answers, so an expression an agent tested
 * on one relay filters identically on the other.
 *
 * Context (every variable always present):
 *   body          parsed JSON body, or null when it isn't JSON
 *   headers       lowercased header map, as stored in the envelope
 *   query         query-string map
 *   method        uppercased HTTP method
 *   verified      the signature check's result for this delivery
 *   content_type  content-type header or null
 *
 * true delivers ("passed"); false keeps the delivery as "filtered", never
 * delivered; anything else (an evaluation error, a non-boolean, a missing
 * field without has()) FAILS OPEN: delivered, with the error recorded. A
 * broken filter must degrade to noise, never to silently dropped events.
 *
 * matches() is refused (JS RegExp backtracks, so a sender controlling the
 * input could burn unbounded CPU through an innocent pattern), nested
 * comprehensions are refused, and comprehensions fail open on a body too
 * large for them.
 */

import { check, parse } from '@marcbachmann/cel-js'

/** As on the platform, where it is the column's length constraint. */
export const MAX_FILTER_EXP_LENGTH = 2048
const MAX_ERROR_LENGTH = 300

export interface FilterContext {
  body: unknown
  headers: Record<string, string>
  query: Record<string, string>
  method: string
  verified: boolean
  content_type: string | null
}

export type FilterEvaluation =
  | { outcome: 'passed' }
  | { outcome: 'filtered' }
  | { outcome: 'error'; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function truncateError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e)
  const firstLine = message.split('\n')[0]
  return firstLine.length > MAX_ERROR_LENGTH ? `${firstLine.slice(0, MAX_ERROR_LENGTH)}…` : firstLine
}

const BANNED_FUNCTIONS = new Set(['matches'])
const BANNED_FUNCTION_ERROR =
  'matches() is not supported in filter expressions (regex evaluation is not linear-time here); ' +
  'use contains(), startsWith(), or endsWith() instead'

function findBannedFunction(node: unknown): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findBannedFunction(child)
      if (hit) return hit
    }
    return null
  }
  if (typeof node !== 'object' || node === null) return null
  const record = node as { op?: unknown; args?: unknown }
  if (
    (record.op === 'call' || record.op === 'rcall') &&
    Array.isArray(record.args) &&
    typeof record.args[0] === 'string' &&
    BANNED_FUNCTIONS.has(record.args[0])
  ) {
    return record.args[0]
  }
  return findBannedFunction(record.args)
}

// A comprehension inside another's per-element body costs O(N^depth) over an
// attacker-sized body. Chaining (a.map(...).all(...)) stays linear.
const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'map', 'filter'])
const NESTED_COMPREHENSION_ERROR =
  'comprehensions (all/exists/exists_one/map/filter) cannot be nested inside another comprehension; ' +
  'use a single comprehension per list'

function isComprehension(record: { op?: unknown; args?: unknown }): record is { op: 'rcall'; args: [string, unknown, unknown] } {
  return (
    record.op === 'rcall' &&
    Array.isArray(record.args) &&
    typeof record.args[0] === 'string' &&
    COMPREHENSIONS.has(record.args[0])
  )
}

function hasNestedComprehension(node: unknown, insideComprehension = false): boolean {
  if (Array.isArray(node)) return node.some((child) => hasNestedComprehension(child, insideComprehension))
  if (typeof node !== 'object' || node === null) return false
  const record = node as { op?: unknown; args?: unknown }
  if (isComprehension(record)) {
    if (insideComprehension) return true
    const [, receiver, macroArgs] = record.args
    return hasNestedComprehension(receiver, false) || hasNestedComprehension(macroArgs, true)
  }
  return hasNestedComprehension(record.args, insideComprehension)
}

function countComprehensions(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((sum: number, child) => sum + countComprehensions(child), 0)
  if (typeof node !== 'object' || node === null) return 0
  const record = node as { op?: unknown; args?: unknown }
  return (isComprehension(record) ? 1 : 0) + countComprehensions(record.args)
}

/** Above this (comprehensions × longest list × body size) a filter fails open instead of running. */
export const MAX_COMPREHENSION_WORK = 5_000_000
const COMPREHENSION_WORK_ERROR =
  "body is too large for this filter's all/exists/exists_one/map/filter calls; " +
  'the event was delivered without filtering'

/** Longest list and rough size (nodes + string chars). Iterative, so a deep body cannot overflow the stack. */
function measureBody(value: unknown): { longestList: number; size: number } {
  let longestList = 0
  let size = 0
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const current = stack.pop()
    size += 1
    if (typeof current === 'string') {
      size += current.length
    } else if (Array.isArray(current)) {
      longestList = Math.max(longestList, current.length)
      for (const item of current) stack.push(item)
    } else if (typeof current === 'object' && current !== null) {
      for (const [key, item] of Object.entries(current)) {
        size += key.length
        stack.push(item)
      }
    }
  }
  return { longestList, size }
}

/**
 * Validates an untrusted expression where an endpoint is created or changed:
 * syntax errors and expressions that provably aren't boolean are refused, so
 * a stored expression can only fail on data-dependent errors (which fail open).
 */
export function validateFilterExpression(value: unknown): { ok: true; expression: string } | { ok: false; error: string } {
  if (typeof value !== 'string') return { ok: false, error: 'filter_exp must be a string' }
  const expression = value.trim()
  if (!expression) return { ok: false, error: 'filter_exp must not be empty (use null to clear the filter)' }
  if (expression.length > MAX_FILTER_EXP_LENGTH) {
    return { ok: false, error: `filter_exp exceeds ${MAX_FILTER_EXP_LENGTH} characters` }
  }
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(expression)
  } catch (e) {
    return { ok: false, error: `invalid CEL expression: ${truncateError(e)}` }
  }
  if (findBannedFunction(parsed.ast)) return { ok: false, error: BANNED_FUNCTION_ERROR }
  if (hasNestedComprehension(parsed.ast)) return { ok: false, error: NESTED_COMPREHENSION_ERROR }
  const typed = check(expression)
  if (!typed.valid) {
    return { ok: false, error: `invalid CEL expression: ${truncateError(typed.error ?? 'type check failed')}` }
  }
  // Unregistered variables (body, headers, …) infer as dyn, so a concrete
  // non-bool type means the expression can never be a predicate.
  if (typed.type !== undefined && typed.type !== 'bool' && typed.type !== 'dyn') {
    return { ok: false, error: `filter_exp must evaluate to a boolean, but statically evaluates to ${typed.type}` }
  }
  return { ok: true, expression }
}

const CEL_TYPE_NAMES: Record<string, string> = {
  bigint: 'int',
  number: 'double',
  string: 'string',
  object: 'map/list',
  undefined: 'null',
  boolean: 'bool',
}

/** Evaluates a stored expression against one delivery. Never throws: every failure is the fail-open "error". */
export function evaluateFilter(expression: string, ctx: FilterContext): FilterEvaluation {
  let result: unknown
  try {
    const parsed = parse(expression)
    // Checked again here, so a stored expression written before a rule still fails open.
    if (findBannedFunction(parsed.ast)) return { outcome: 'error', error: BANNED_FUNCTION_ERROR }
    if (hasNestedComprehension(parsed.ast)) return { outcome: 'error', error: NESTED_COMPREHENSION_ERROR }
    const comprehensions = countComprehensions(parsed.ast)
    if (comprehensions > 0) {
      const { longestList, size } = measureBody(ctx.body)
      if (comprehensions * longestList * size > MAX_COMPREHENSION_WORK) {
        return { outcome: 'error', error: COMPREHENSION_WORK_ERROR }
      }
    }
    result = parsed({
      body: ctx.body,
      headers: ctx.headers,
      query: ctx.query,
      method: ctx.method,
      verified: ctx.verified,
      content_type: ctx.content_type,
    })
  } catch (e) {
    return { outcome: 'error', error: truncateError(e) }
  }
  if (typeof result !== 'boolean') {
    const typeName = result === null ? 'null' : (CEL_TYPE_NAMES[typeof result] ?? typeof result)
    return { outcome: 'error', error: `filter returned ${typeName} instead of a boolean` }
  }
  return result ? { outcome: 'passed' } : { outcome: 'filtered' }
}

/**
 * The evaluation context of a kept envelope. Shared by ingest and the
 * test-filter dry run so both evaluate identically. Null for envelopes that
 * never see a filter (handshakes).
 */
export function filterContextFromEnvelope(envelope: unknown): FilterContext | null {
  if (!isRecord(envelope) || envelope.kind !== 'event') return null

  let body: unknown = null
  if (envelope.body_encoding === 'utf8' && typeof envelope.body === 'string') {
    try {
      body = JSON.parse(envelope.body)
    } catch {
      body = null
    }
  }
  const headers: Record<string, string> = {}
  if (isRecord(envelope.headers)) {
    for (const [key, value] of Object.entries(envelope.headers)) if (typeof value === 'string') headers[key] = value
  }
  const query: Record<string, string> = {}
  if (isRecord(envelope.query)) {
    for (const [key, value] of Object.entries(envelope.query)) if (typeof value === 'string') query[key] = value
  }
  return {
    body,
    headers,
    query,
    method: typeof envelope.method === 'string' ? envelope.method : 'POST',
    verified: envelope.verified === true,
    content_type: typeof envelope.content_type === 'string' ? envelope.content_type : null,
  }
}
