import { useEffect, useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import {
  USER_SETTINGS_QUERY_KEY,
  USER_SETTINGS_WRITE_SCOPE,
  useUserSettings,
  type UserSettingsData,
} from './use-user-settings'

function detectBrowserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

/**
 * Tells the server which time zone this browser runs in, when it differs from
 * the one stored for the person. The server only knows its own zone, which on
 * Cloud is UTC, so without this an agent's clock and scheduled tasks start in
 * UTC for everyone. The server decides what to do with it: it keeps the zone
 * for a person who has not chosen one and ignores it otherwise
 * (`applyBrowserTimezoneWhenNotChosen`).
 *
 * Once per mount of the signed-in app, so once a page load for the person
 * signed in: a chosen zone still differs from the browser's after the report,
 * and asking again would change nothing. A report that fails is dropped; the
 * next page load sends it again. On Desktop the two zones are the same and
 * nothing is sent.
 */
export function useReportBrowserTimezone(): void {
  const queryClient = useQueryClient()
  const { data: userSettings } = useUserSettings()
  const hasReported = useRef(false)

  const { mutate: report } = useMutation<UserSettingsData, Error, string>({
    scope: USER_SETTINGS_WRITE_SCOPE,
    // Nobody asked for this write, so its failure is not theirs to read about.
    meta: { skipGlobalErrorToast: true },
    mutationFn: async (timezone) => {
      const res = await apiFetch('/api/user-settings/browser-timezone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone }),
      })
      if (!res.ok) throw new Error('Failed to report the browser time zone')
      return res.json()
    },
    onSuccess: (data) => {
      queryClient.setQueryData(USER_SETTINGS_QUERY_KEY, data)
    },
  })

  const settingsLoaded = userSettings !== undefined
  const storedTimezone = userSettings?.timezone
  useEffect(() => {
    if (!settingsLoaded || hasReported.current) return
    const browserTimezone = detectBrowserTimezone()
    if (!browserTimezone || browserTimezone === storedTimezone) return
    hasReported.current = true
    report(browserTimezone)
  }, [settingsLoaded, storedTimezone, report])
}

/**
 * Where the report mounts: a leaf, so the mutation's state changes render
 * this and not the root layout.
 */
export function BrowserTimezoneReporter(): null {
  useReportBrowserTimezone()
  return null
}
