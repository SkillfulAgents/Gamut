import { z } from 'zod'

export const tavusId = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/)
export const tavusSelectionSchema = z.object({ faceId: tavusId, voiceId: tavusId.optional() }).strict()
export const tavusConnectionSchema = tavusSelectionSchema.extend({ palId: tavusId })
export type TavusConnection = z.infer<typeof tavusConnectionSchema>
