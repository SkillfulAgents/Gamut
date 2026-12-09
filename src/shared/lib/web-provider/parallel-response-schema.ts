import { z } from 'zod'

export const ParallelRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number().nullish(), // null on an error the server could not tie to a request
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})

export const ParallelInitializeSchema = z.object({ protocolVersion: z.string() })
export const ParallelToolsSchema = z.object({ tools: z.array(z.object({ name: z.string() })) })
export const ParallelToolResultSchema = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
})
export type ParallelToolResult = z.infer<typeof ParallelToolResultSchema>

export const ParallelSearchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullable().optional(),
    excerpts: z.array(z.string()),
    publish_date: z.string().nullable().optional(),
  })),
  warnings: z.array(z.object({ message: z.string() })).nullable().optional(),
})

// web_fetch answers a page it could not read with HTTP 200, no result and an entry in `errors`.
export const ParallelFetchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullish(),
    full_content: z.string().nullish(),
    publish_date: z.string().nullish(),
  })),
  errors: z.array(z.object({
    error_type: z.string(),
    http_status_code: z.number().nullish(),
  })).nullish(),
})
