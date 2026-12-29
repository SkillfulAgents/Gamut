import { z } from 'zod'

const APNS_TOKEN = /^[0-9a-f]{64,200}$/i

// iOS registrations predate the platform field. Keep the token formats
// disjoint so the original DELETE /devices/:token also works for Android.
export function canonicalDeviceToken(token: string): string {
  return APNS_TOKEN.test(token) ? token.toLowerCase() : token
}

const device = z.object({
  deviceName: z.string().max(120).optional(),
  environment: z.enum(['sandbox', 'production']).default('production'),
  workspaceTag: z.string().max(128).optional(),
})

export const apnsDeviceRegisterRequestSchema = z.union([
  device.extend({
    platform: z.literal('ios').default('ios'),
    token: z.string().regex(APNS_TOKEN).transform(canonicalDeviceToken),
  }),
  device.extend({
    platform: z.literal('android'),
    // Android supplies an opaque, case-sensitive Firebase installation ID.
    token: z.string().regex(/^[A-Za-z0-9_.:=-]{20,4096}$/).refine(token => !APNS_TOKEN.test(token)),
    workspaceTag: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  }),
])

export type ApnsDeviceRegisterRequest = z.infer<typeof apnsDeviceRegisterRequestSchema>
