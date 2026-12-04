import { getProviderDisplayName } from '@shared/lib/account-providers/service-catalog'
import { COMMON_MCP_SERVERS } from '@shared/lib/mcp/common-servers'

/**
 * What people are told before a Google login opens (SUP-1891). Google requires
 * this notice in the app, right before its consent page. Keep every line true
 * to the permissions the login asks for and to the privacy policy: promise
 * nothing here about training, retention or deletion.
 */

export const PRIVACY_POLICY_URL = 'https://www.gamut.so/pages/privacy-policy'
export const GOOGLE_DATA_HELP_URL = 'https://www.gamut.so/docs/connections/google-data'

/** The service a login is for: a connected account's toolkit, or a remote MCP server. */
export type LoginService = { toolkit: string } | { mcpUrl: string; name: string }

export interface GoogleAccessNotice {
  name: string
  iconSlug: string
  /** What agents can see and change, with an example. */
  access: string
  /** Who else gets the data. */
  sharing: string
}

interface ServiceWording {
  /** Completes "Gamut will be able to …". */
  can: string
  /** Completes "so your agents can do things like …". */
  example: string
}

/**
 * Edit the wording here. Each `can` covers the permissions the service's login
 * asks for, so change it when those change. Sheets, Docs and Slides ask for all
 * of Drive, and Gmail also asks for settings, contacts and profile details.
 */
const SERVICE_WORDING = {
  gmail: {
    can: 'read, send, change and delete your email, change Gmail settings such as filters and signatures, and see your contacts and Google profile details',
    example: 'summarize your inbox or draft a reply',
  },
  googlecalendar: {
    can: 'see, change, share and delete your calendars and events',
    example: 'find a free time or book a meeting',
  },
  googledrive: {
    can: 'see, create, change, share and delete all files in your Google Drive',
    example: 'find a document or save a report to a folder',
  },
  googlesheets: {
    can: 'see, create, change and delete your spreadsheets and all other files in your Google Drive',
    example: 'analyze a spreadsheet or add new rows',
  },
  googledocs: {
    can: 'see, create, change and delete your documents and all other files in your Google Drive',
    example: 'summarize a document or write a first draft',
  },
  googleslides: {
    can: 'see, create, change and delete your presentations and all other files in your Google Drive',
    example: 'build a presentation or update a slide',
  },
  googlemeet: {
    can: 'create meetings, change your meeting settings, and see meeting details such as who joined, recordings and transcripts',
    example: 'set up a meeting link or check who attended',
  },
  googletasks: {
    can: 'see, create, change and delete your tasks and task lists',
    example: 'add a to-do or list what is due this week',
  },
  youtube: {
    can: 'see and manage your YouTube account and any partner content, including uploading, changing and deleting videos, playlists, comments and captions, and seeing your channel members',
    example: 'upload a video or summarize its comments',
  },
} satisfies Record<string, ServiceWording>

/** Google logins without wording of their own. The catalog test fails when a new Google service is in neither list. */
const GENERIC_WORDING_TOOLKITS: ReadonlySet<string> = new Set([
  'googleads',
  'google_analytics',
  'googlebigquery',
  'google_search_console',
  'notebook_lm',
  'google_classroom',
  'googlephotos',
  'googlesuper',
  'google_maps',
])

function hasOwnWording(toolkit: string): toolkit is keyof typeof SERVICE_WORDING {
  return Object.hasOwn(SERVICE_WORDING, toolkit)
}

// Some of these logins ask for more than the service itself (Maps and BigQuery
// ask for all of Google Cloud), so it points at Google's list.
function genericAccess(name: string): string {
  return `Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your ${name} data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it.`
}

// "This data", not "Sheets data": several logins reach past the service they are named after.
const SHARING = 'Any of this data an agent needs is shared with the AI model you use and the company that provides it.'

// Connected accounts are named after their Google account. An MCP login asks for no email.
const EMAIL = 'Gamut also sees the email address of the Google account you choose.'

function isGoogleHost(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith('.googleapis.com')
  } catch {
    return false
  }
}

/** The notice to show before this login, or null when it is not a Google login. */
export function getGoogleAccessNotice(service: LoginService): GoogleAccessNotice | null {
  if ('mcpUrl' in service) {
    if (!isGoogleHost(service.mcpUrl)) return null
    const iconSlug = COMMON_MCP_SERVERS.find((server) => server.url === service.mcpUrl)?.slug ?? 'google'
    return { name: service.name, iconSlug, access: genericAccess(service.name), sharing: SHARING }
  }
  const { toolkit } = service
  const name = getProviderDisplayName(toolkit)
  if (hasOwnWording(toolkit)) {
    const { can, example } = SERVICE_WORDING[toolkit]
    return {
      name,
      iconSlug: toolkit,
      access: `Gamut will be able to ${can}, so your agents can do things like ${example}. ${EMAIL}`,
      sharing: SHARING,
    }
  }
  if (!GENERIC_WORDING_TOOLKITS.has(toolkit)) return null
  return { name, iconSlug: toolkit, access: `${genericAccess(name)} ${EMAIL}`, sharing: SHARING }
}
