import { z } from 'zod'

/** A consumer's retry wakeup. In memory, like the queue it wakes: the key is one registration's. */
export const relayConsumerRetryPayloadSchema = z.object({ consumerKey: z.string() })
export type RelayConsumerRetryPayload = z.infer<typeof relayConsumerRetryPayloadSchema>
