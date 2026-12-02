import { z } from 'zod'

// `GET /connected_accounts/:id`: the provider-side name Composio fills in for
// some toolkits once the connection is active. Absent on many records.
export const ConnectionDisplayNameSchema = z.object({
  state: z.object({ val: z.object({ displayName: z.string().nullish() }).optional() }).optional(),
})
