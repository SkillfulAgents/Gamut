import { z } from 'zod'

// Only project the fields used for accounting. Content is consulted for tool
// ownership when reconstructing requestless responses, never to infer fees.
const count = z.int().nonnegative()
const tokenUsageSchema = z.object({
  // Messages permits null cache counters, and the streaming delta also
  // permits null input. Other counters on that row are still billable.
  input_tokens: count.nullish(),
  output_tokens: count.optional(),
  cache_creation_input_tokens: count.nullish(),
  cache_read_input_tokens: count.nullish(),
  cache_creation: z.object({
    ephemeral_5m_input_tokens: count.optional(),
    ephemeral_1h_input_tokens: count.optional(),
  }).nullish(),
  speed: z.string().nullish(),
  // A bad service counter should not discard valid model usage.
  server_tool_use: z.unknown().optional(),
})

export const serverToolUseSchema = z.object({
  web_search_requests: count.optional(),
})

const iterationFields = tokenUsageSchema.extend({
  type: z.string().optional(),
  model: z.string().nullish(),
})

// A corrupt message is still a message. Dropping it would make a partial
// set of cache durations look complete, or hide evidence that this is a
// zeroed compaction copy. Never recover an advisor's *bill* this way.
const damagedMessage = z.object({
  type: z.literal('message'),
  input_tokens: count.optional().catch(undefined),
  output_tokens: count.optional().catch(undefined),
  cache_creation_input_tokens: count.optional().catch(undefined),
  cache_read_input_tokens: count.optional().catch(undefined),
  cache_creation: tokenUsageSchema.shape.cache_creation.catch(undefined),
}).transform(row => ({ ...row, damaged: true as const }))

const iterationSchema = iterationFields.extend({
  // An advisor can itself have a per-message split. Only the immediate
  // advisor calls are independent requests, never recursively bill them.
  iterations: z.array(iterationFields.or(damagedMessage).nullable().catch(null)).nullish().catch([null]),
}).refine(row => row.type !== 'advisor_message' || (
  row.input_tokens !== null && row.cache_creation_input_tokens !== null &&
  row.cache_read_input_tokens !== null && row.speed !== null
)).or(damagedMessage)

const provenanceSchema = z.object({
  sessionId: z.string().min(1).optional(),
  uuid: z.string().optional().catch(undefined),
  parentUuid: z.string().nullish().catch(undefined),
  // A malformed fork stamp says nothing about whether this was copied.
  forkedFrom: z.object({ sessionId: z.string() }).optional().catch(undefined),
})

// Only the envelope can date a record or link it to a session. A tool's
// arbitrary output can contain misleading field names at other depths.
export const transcriptProbeSchema = z.object({
  sessionId: provenanceSchema.shape.sessionId.catch(undefined),
  timestamp: z.string().optional().catch(undefined),
  data: z.object({
    message: z.object({ timestamp: z.string() }),
  }).optional().catch(undefined),
})

export const usageEntrySchema = provenanceSchema.extend({
  timestamp: z.iso.datetime({ offset: true }).optional(),
  version: z.string().regex(/^\d+\.\d+\.\d/).optional(),
  requestId: z.string().min(1).optional(),
  isSidechain: z.boolean().optional(),
  costUSD: z.number().optional().catch(undefined),
  advisorModel: z.string().nullish(),
  message: z.object({
    id: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    content: z.unknown().optional(),
    usage: tokenUsageSchema.extend({
      // Keep the main response and other advisors if one iteration is corrupt.
      iterations: z.array(iterationSchema.nullable().catch(null)).nullish().catch([null]),
    }).nullish(),
  }).nullish(),
})

export type TokenUsage = z.infer<typeof tokenUsageSchema>
export type UsageEntry = z.infer<typeof usageEntrySchema>

export const transcriptLinkSchema = provenanceSchema.extend({
  type: z.string().optional(),
  message: z.object({ usage: z.unknown().optional(), content: z.unknown().optional() }).nullish(),
  data: z.unknown().optional(),
})
export type TranscriptLink = z.infer<typeof transcriptLinkSchema>
export const toolUseSchema = z.object({ type: z.literal('tool_use'), id: z.string().min(1) })
export const toolResultsSchema = z.array(z.object({
  type: z.literal('tool_result'), tool_use_id: z.string().min(1),
})).nonempty()

const agentProgressSchema = z.object({
  type: z.literal('agent_progress').optional(),
  message: z.looseObject({ type: z.literal('assistant').optional() }),
})
const progressUsageSchema = usageEntrySchema.omit({
  version: true, sessionId: true, forkedFrom: true, uuid: true, parentUuid: true,
})

/** Older SDKs also put subagent responses in progress.data.message (#977).
 * Only the outer envelope knows the owning session and fork provenance.
 * Use the inner timestamp, request ID, sidechain flag and counters. */
export function parseUsageEntry(value: unknown, row: TranscriptLink): UsageEntry | undefined {
  if (row.message?.usage != null) return usageEntrySchema.parse(value)
  if (row.type !== undefined && row.type !== 'progress') return
  const progress = agentProgressSchema.safeParse(row.data)
  if (!progress.success) return
  // Unrelated tool progress can be ignored. Once the wrapper is known,
  // malformed counters must reach the loader's incomplete-data indicator.
  const inner = progressUsageSchema.parse(progress.data.message)
  return {
    ...inner, sessionId: row.sessionId, forkedFrom: row.forkedFrom,
    uuid: row.uuid, parentUuid: row.parentUuid, isSidechain: inner.isSidechain ?? true,
  }
}

export const hourlyCacheMessageIdSchema = z.string().min(1).max(512)

function reportsHourlyWrites(usage: TokenUsage & {
  iterations?: ((TokenUsage & { type?: string }) | null)[] | null
}) {
  // A zeroed compaction row can retain its old duration fields.
  if (usage.cache_creation_input_tokens === 0) return false
  return usage.cache_creation?.ephemeral_1h_input_tokens || usage.iterations?.some(
    item => item?.type === 'message' && item.cache_creation?.ephemeral_1h_input_tokens,
  )
}

/** A response's message ID stays the same across its SDK content blocks.
 * Advisor turns can carry the duration detail only inside iterations. */
export function hourlyCacheMessageId(message: unknown): string | undefined {
  const parsed = usageEntrySchema.shape.message.safeParse(message)
  if (!parsed.success || !parsed.data?.usage) return
  const { id, usage } = parsed.data
  if (!reportsHourlyWrites(usage) && !usage.iterations?.some(
    item => item?.type === 'advisor_message' && reportsHourlyWrites(item),
  )) return
  return hourlyCacheMessageIdSchema.safeParse(id).data
}
