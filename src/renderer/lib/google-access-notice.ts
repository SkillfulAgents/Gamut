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
  /**
   * What the person agrees to by continuing and how to take the access back,
   * for a service whose own API policy requires saying so. Only YouTube today.
   */
  terms?: readonly NoticePart[]
}

/** A run of notice text, or a link inside it. */
export type NoticePart = string | { text: string; href: string }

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
} satisfies Record<string, ServiceWording>

/** Google logins without wording of their own. The catalog test fails when a new Google service is in neither list and is not YouTube. */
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

/**
 * YouTube has a notice of its own (SUP-1916). The YouTube API Services
 * Developer Policies ask for more than Google's general ones: say that the
 * connection uses YouTube API Services, that continuing agrees to the YouTube
 * Terms of Service, link Google's privacy policy (III.A.1, III.A.2), and say
 * how to revoke access from Google's security settings (III.D.2). It states no
 * deadline for deleting stored data: none is shipped.
 */
const YOUTUBE_TOOLKIT = 'youtube'

const YOUTUBE_ACCESS = 'Gamut will be able to see and manage your YouTube channel, including uploading, changing and deleting videos, playlists, comments and captions, and seeing your channel analytics, so your agents can do things like upload a video or reply to a comment.'

const YOUTUBE_TERMS: readonly NoticePart[] = [
  'This connection uses YouTube API Services. By continuing, you agree to the ',
  { text: 'YouTube Terms of Service', href: 'https://www.youtube.com/t/terms' },
  ' and ',
  { text: 'Gamut’s privacy policy', href: PRIVACY_POLICY_URL },
  '. The ',
  { text: 'Google Privacy Policy', href: 'https://www.google.com/policies/privacy' },
  ' also applies. You can remove Gamut’s access at any time, in Gamut or from ',
  { text: 'Google’s security settings', href: 'https://security.google.com/settings/security/permissions' },
  '.',
]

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
  if (toolkit === YOUTUBE_TOOLKIT) {
    return { name, iconSlug: toolkit, access: `${YOUTUBE_ACCESS} ${EMAIL}`, sharing: SHARING, terms: YOUTUBE_TERMS }
  }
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
