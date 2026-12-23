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
 * Tells the server which time zone this browser runs in, until the person's
 * zone is settled. The server only knows its own zone, which on Cloud is UTC,
 * so without this an agent's clock and scheduled tasks start in UTC for
 * everyone. The server settles the zone from the first report and says so in
 * the settings (`timezoneInitialized`, see `initializeTimezoneFromBrowser`),
 * and from then on nothing is sent: not on a reload, on another device, or
 * from another zone.
 *
 * At most once per mount of the signed-in app. A report that fails is dropped;
 * the next page load sends it again.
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

  // Only an explicit false: the flag is undefined while the settings load, and
  // on a server older than the flag, which has no route to report to.
  const awaitsBrowserTimezone = userSettings?.timezoneInitialized === false
  useEffect(() => {
    if (!awaitsBrowserTimezone || hasReported.current) return
    const browserTimezone = detectBrowserTimezone()
    if (!browserTimezone) return
    hasReported.current = true
    report(browserTimezone)
  }, [awaitsBrowserTimezone, report])
}

/**
 * Where the report mounts: a leaf, so the mutation's state changes render
 * this and not the root layout.
 */
export function BrowserTimezoneReporter(): null {
  useReportBrowserTimezone()
  return null
}
