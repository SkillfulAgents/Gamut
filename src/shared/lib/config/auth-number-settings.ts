import { z } from 'zod'

/** Allowed range of each auth number setting, checked by the settings page and the settings patch. */
export const authNumberSettingsSchema = z.object({
  passwordMinLength: z.number().min(8).max(128),
  sessionIdleTimeoutMin: z.number().min(5),
  // 400 days: a cookie's Max-Age cannot be longer, so a longer session fails every sign-in.
  sessionMaxLifetimeHrs: z.number().min(1).max(9600),
  maxConcurrentSessions: z.number().min(1),
  accountLockoutThreshold: z.number().min(1),
  accountLockoutDurationMin: z.number().min(0),
})

export type AuthNumberSetting = keyof typeof authNumberSettingsSchema.shape
