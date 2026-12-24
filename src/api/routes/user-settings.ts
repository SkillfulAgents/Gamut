import { Hono } from 'hono'
import { Authenticated } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import {
  agentFolderSettingsWriteSchema,
  browserTimezoneReportSchema,
  experimentSettingsWriteSchema,
  teamBrainViewsWriteSchema,
  getUserSettings,
  initializeTimezoneFromBrowser,
  updateUserSettings,
  userVoiceSettingsWriteSchema,
  type UserSettingsData,
  type UserSettingsResponse,
} from '@shared/lib/services/user-settings-service'
import { getSettings } from '@shared/lib/config/settings'
import { getVoiceProvider } from '@shared/lib/voice'
import { personalTtsVoice, voiceRouting } from '@shared/lib/voice/routing'

// The personal settings API reads and writes one active voice, including on iOS.
async function forClient(settings: UserSettingsData): Promise<UserSettingsResponse> {
  if (!settings.voice) return { ...settings, voice: undefined }
  const { ttsVoices, ...voice } = settings.voice
  if (!ttsVoices) return { ...settings, voice }
  return { ...settings, voice: { ...voice, ttsVoice: personalTtsVoice((await getSettings()).voice, settings.voice) } }
}

const userSettingsRouter = new Hono()

userSettingsRouter.use('*', Authenticated())

// GET /api/user-settings - Get current user's settings
userSettingsRouter.get('/', async (c) => {
  const userId = getCurrentUserId(c)
  const settings = await getUserSettings(userId)
  return c.json(await forClient(settings))
})

// PUT /api/user-settings - Update current user's settings
userSettingsRouter.put('/', async (c) => {
  const userId = getCurrentUserId(c)
  const body = await c.req.json()
  // The stored schema is read-tolerant for the folder fields — it drops what
  // it cannot parse instead of failing — so a malformed write would silently
  // erase the field it targets. Reject it here instead.
  const folderFields = agentFolderSettingsWriteSchema.safeParse(body)
  if (!folderFields.success) {
    return c.json({ error: 'Invalid agent folder settings' }, 400)
  }
  // Same for the voice fields: the stored schema drops what it cannot parse.
  const voiceFields = userVoiceSettingsWriteSchema.safeParse(body)
  if (!voiceFields.success) {
    return c.json({ error: 'Invalid voice settings' }, 400)
  }
  if (!teamBrainViewsWriteSchema.safeParse(body).success) {
    return c.json({ error: 'Invalid Team Brain views' }, 400)
  }
  // The stored switch map keeps unknown ids; a write may not add them.
  if (!experimentSettingsWriteSchema.safeParse(body).success) {
    return c.json({ error: 'Invalid experiment settings' }, 400)
  }
  // Which voice ids exist is the configured provider's business.
  const ttsVoice = voiceFields.data.voice?.ttsVoice
  if (ttsVoice) {
    const settings = await getSettings()
    const { tts } = voiceRouting(settings.voice)
    const provider = tts && getVoiceProvider(tts)
    if (!provider?.isReadyFor('tts', settings) || !provider.hasTtsVoice(ttsVoice)) {
      return c.json({ error: 'Unknown text-to-speech voice' }, 400)
    }
  }
  const updated = await updateUserSettings(userId, body)
  return c.json(await forClient(updated))
})

// POST /api/user-settings/browser-timezone - The zone the caller's browser runs in.
// A browser sends it while the settings say `timezoneInitialized: false`. The
// server settles the person's zone from it once, and answers the settings
// either way, so the browser shows what was kept and stops asking.
userSettingsRouter.post('/browser-timezone', async (c) => {
  const userId = getCurrentUserId(c)
  const report = browserTimezoneReportSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!report.success) {
    return c.json({ error: 'Invalid time zone' }, 400)
  }
  const settings = await initializeTimezoneFromBrowser(userId, report.data.timezone)
  return c.json(await forClient(settings))
})

export default userSettingsRouter
