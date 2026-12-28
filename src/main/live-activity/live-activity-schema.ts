import { z } from 'zod'

/** The bridge's reply to every call (native/macos/live-activity/LiveActivityBridge.swift). */
export const liveActivityReplySchema = z.object({
  ok: z.boolean(),
  /** False before macOS 27.3. */
  available: z.boolean().optional(),
  /** False when the person turned Live Activities off for the app in System Settings. */
  enabled: z.boolean().optional(),
  /** The app's activities after the call. Absent when the bridge could not read the command. */
  count: z.number().optional(),
  action: z.enum(['started', 'updated', 'ended']).optional(),
  /** An ActivityAuthorizationError case, e.g. `visibility`, or a bridge error. */
  error: z.string().optional(),
})
export type LiveActivityReply = z.infer<typeof liveActivityReplySchema>
