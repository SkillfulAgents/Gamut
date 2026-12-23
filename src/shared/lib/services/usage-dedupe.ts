import type { SpeedMultipliers } from '../llm-provider/model-pricing-schema'

export interface ParsedTokenUsage {
  inputTokens: number
  outputTokens: number
  cacheCreation5mTokens: number
  cacheCreation1hTokens: number
  cacheReadTokens: number
  webSearchRequests: number
  speed?: keyof SpeedMultipliers
  hasSpeedMetadata: boolean
  hasCacheSplit: boolean
}

export interface CountedUsage extends ParsedTokenUsage {
  date: string
  model: string
  timestampMs: number
  messageId?: string
  requestId?: string
  sessionId: string
  /** The host session that owns this file, including nested workflows. */
  pathSession: string
  responseId?: string
  hasProvenance: boolean
  isSidechain: boolean
  recordsCost: boolean
  fileOrder: number
}

function writes(row: ParsedTokenUsage) {
  return row.cacheCreation5mTokens + row.cacheCreation1hTokens
}

export function tokenCount(row: ParsedTokenUsage) {
  return row.inputTokens + row.outputTokens + row.cacheReadTokens + writes(row)
}

function speedRank(row: CountedUsage) {
  // The proxy also reports an explicit flex tier. It wins over a missing
  // speed even when it lowers the price of the response.
  return row.speed === 'fast' ? 3 : row.speed === 'slow' ? 2 : Number(row.hasSpeedMetadata)
}

function compare(a: CountedUsage, b: CountedUsage) {
  return Number(b.isSidechain) - Number(a.isSidechain)
    || tokenCount(a) - tokenCount(b)
    || speedRank(a) - speedRank(b)
    || Number(a.hasCacheSplit) - Number(b.hasCacheSplit)
    || Number(a.recordsCost) - Number(b.recordsCost)
    || b.fileOrder - a.fileOrder
}

function richest(copies: CountedUsage[]) {
  // Pricing and user overrides must never select which response survived.
  const best = { ...copies.reduce((a, b) => compare(a, b) >= 0 ? a : b) }
  // The proxy can send speed and cumulative search counts before the final
  // tokens. A replayed parent cannot supply any of these details.
  let speed = best
  let split = best
  for (const row of copies) {
    if (row.isSidechain !== best.isSidechain || row.model !== best.model) continue
    best.webSearchRequests = Math.max(best.webSearchRequests, row.webSearchRequests)
    if (!best.hasSpeedMetadata && row.hasSpeedMetadata && (!speed.hasSpeedMetadata || compare(row, speed) > 0)) {
      speed = row
    }
    if (!best.hasCacheSplit && row.hasCacheSplit && writes(row) === writes(best) &&
        (!split.hasCacheSplit || compare(row, split) > 0)) split = row
  }
  best.speed = speed.speed
  best.cacheCreation1hTokens = split.cacheCreation1hTokens
  best.cacheCreation5mTokens = split.cacheCreation5mTokens
  return best
}

/**
 * Reconcile copies of ONE message (or one advisor ordinal). An explicit
 * request survives a copy to another session. Without that id, the session
 * and timestamp or linked response must agree. A rewrite can connect two
 * groups, so keep every identity until the end, even on a discarded row.
 */
export function dedupeSnapshots(rows: CountedUsage[]): CountedUsage[] {
  if (rows.length <= 1) return rows
  if (rows[0].requestId && rows.every(row => row.requestId === rows[0].requestId)) return [richest(rows)]

  // Reads finish concurrently. Only transcript order can break a tie.
  rows.sort((a, b) => a.fileOrder - b.fileOrder)
  const parent = rows.map((_, i) => i)
  const request = rows.map(row => row.isSidechain ? undefined : row.requestId)
  function root(i: number): number {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  function join(i: number, j: number) {
    const a = root(i)
    const b = root(j)
    // A replay with B's exact id can also look like a replay of A. Even
    // through a chain of aliases, never combine distinct main requests.
    if (request[a] && request[b] && request[a] !== request[b]) return
    parent[a] = b
    request[b] ??= request[a]
  }

  const keys = new Map<string, number>()
  function match(key: string, i: number) {
    const prior = keys.get(key)
    if (prior === undefined) keys.set(key, i)
    else join(i, prior)
  }

  const sessions = new Map<string, number>()
  // Some legacy translated streams have no session or UUIDs and omit requestId on
  // the final snapshot. Use this fallback only with one possible request.
  const mixed = new Map<string, number | null>()
  function remember(key: string, i: number) {
    const previous = mixed.get(key)
    if (previous === undefined) mixed.set(key, i)
    else if (previous !== null && rows[previous].requestId !== rows[i].requestId) mixed.set(key, null)
  }
  const prompt = (row: CountedUsage, time: number | string) => JSON.stringify([
    row.sessionId, time, row.model, row.inputTokens, writes(row), row.cacheReadTokens,
  ])

  for (const [i, row] of rows.entries()) {
    if (row.requestId) {
      match('request:' + row.requestId, i)
      if (!row.isSidechain && !row.hasProvenance) {
        remember(prompt(row, row.timestampMs), i)
        remember(prompt(row, row.date), i)
      }
    } else {
      match(JSON.stringify([row.sessionId, row.timestampMs]), i)
      if (row.responseId) match(JSON.stringify([row.sessionId, row.responseId]), i)
    }

    const previous = sessions.get(row.sessionId)
    if (previous === undefined || (rows[previous].isSidechain && !row.isSidechain) ||
        (!row.isSidechain && row.requestId && !rows[previous].requestId)) sessions.set(row.sessionId, i)
  }

  for (const [i, row] of rows.entries()) {
    if (row.isSidechain) {
      // /btw can replay its parent's whole prompt under a new request id.
      // Limit this exception to the session that actually has the parent.
      join(i, sessions.get(row.sessionId)!)
    } else if (!row.requestId && !row.hasProvenance && mixed.size > 0) {
      const exact = mixed.get(prompt(row, row.timestampMs))
      const partial = mixed.get(prompt(row, row.date))
      if (exact != null) join(i, exact)
      else if (partial != null && row.outputTokens !== rows[partial].outputTokens) join(i, partial)
    }
  }

  const groups = new Map<number, CountedUsage[]>()
  for (const [i, row] of rows.entries()) {
    const key = root(i)
    const copies = groups.get(key)
    if (copies) copies.push(row)
    else groups.set(key, [row])
  }
  return Array.from(groups.values(), richest)
}
