import { z } from 'zod'

export const YouComRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})

export const YouComInitializeSchema = z.object({ protocolVersion: z.string() })
export const YouComToolsSchema = z.object({ tools: z.array(z.object({ name: z.string() })) })
export const YouComToolResultSchema = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
})

const YouComWebHitSchema = z.object({
  url: z.string(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  snippets: z.array(z.string()).nullish(),
  contents: z.object({ highlights: z.array(z.string()).nullish() }).nullish(),
  page_age: z.string().nullish(),
  // You.com's icon for the result's site, served by its own icon service
  // (https://you.com/favicon?domain=...). A display value, so a malformed one is dropped alone.
  favicon_url: z.string().nullish().catch(undefined),
})

export type YouComWebHit = z.infer<typeof YouComWebHitSchema>

export const YouComSearchResponseSchema = z.object({
  results: z.object({
    web: z.array(YouComWebHitSchema).optional(),
    news: z.array(YouComWebHitSchema).optional(),
  }).optional(),
})
