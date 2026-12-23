import { toolResultsSchema, toolUseSchema, type TranscriptLink, type UsageEntry } from './usage-transcript-schema'

interface Response {
  root: string
  messageId: string
  input: number
  writes: number
  reads: number
}

/**
 * Claude Code writes one JSONL row per content block. Without a request id,
 * follow the response through system rows and answers to its own tool calls.
 * A new prompt, a foreign tool result or a change to the input starts a new
 * response (ccusage #2255). Keep only ids and counters, never tool payloads.
 */
export class ResponseChains {
  private readonly sessions = new Map<string, {
    blocks: Map<string, Response>
    tools: Map<string, Response>
  }>()

  get tracking() {
    return this.sessions.size > 0
  }

  link(row: TranscriptLink, sessionId: string) {
    if (!row.type || !row.uuid || !row.parentUuid || row.message?.usage != null) return
    const session = this.sessions.get(sessionId)
    const parent = session?.blocks.get(row.parentUuid)
    if (!session || !parent) return
    if (row.type === 'user') {
      const results = toolResultsSchema.safeParse(row.message?.content)
      if (!results.success || !results.data.every(block => session.tools.get(block.tool_use_id) === parent)) return
    }
    session.blocks.set(row.uuid, parent)
  }

  block(row: UsageEntry, sessionId: string, input: number, writes: number, reads: number): string | undefined {
    const messageId = row.message?.id
    if (row.requestId || !messageId) return
    let session = this.sessions.get(sessionId)
    const parent = row.parentUuid ? session?.blocks.get(row.parentUuid) : undefined
    let response: Response
    if (parent && parent.messageId === messageId && parent.input === input &&
        parent.writes === writes && parent.reads === reads) {
      response = parent
    } else {
      if (!row.uuid) return
      response = { root: row.uuid, messageId, input, writes, reads }
    }
    if (!session) {
      session = { blocks: new Map(), tools: new Map() }
      this.sessions.set(sessionId, session)
    }
    if (row.uuid) session.blocks.set(row.uuid, response)
    if (Array.isArray(row.message?.content)) {
      for (const item of row.message.content) {
        const tool = toolUseSchema.safeParse(item)
        if (tool.success) session.tools.set(tool.data.id, response)
      }
    }
    return response.root
  }
}
