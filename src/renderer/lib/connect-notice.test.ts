import { describe, expect, it } from 'vitest'
import { SUPPORTED_PROVIDERS, type NoticePart } from '@shared/lib/account-providers/service-catalog'
import { TOOLKIT_ALLOWED_HOSTS, matchesHostPatterns } from '@shared/lib/proxy/allowed-hosts'
import { getConnectNotice, type LoginService } from './connect-notice'

const plainText = (parts: readonly NoticePart[]) => parts.map((part) => (typeof part === 'string' ? part : part.text)).join('')
const links = (parts: readonly NoticePart[]) => parts.flatMap((part) => (typeof part === 'string' ? [] : [[part.text, part.href]]))

// Every login the notice can stand in front of: each catalog account.
const EVERY_SERVICE: [string, LoginService][] = [
  ...SUPPORTED_PROVIDERS.map(({ slug }): [string, LoginService] => [`toolkit:${slug}`, { toolkit: slug }]),
  ['toolkit:not-in-catalog', { toolkit: 'not_in_catalog' }],
]

/**
 * The exact words each notice shows, as shipped in SUP-1891 and SUP-1916 and
 * filmed in the demo video sent for Google's review. A service missing here
 * shows no notice. Change a line only together with what the login asks for,
 * and know that it changes what Google reviewed.
 */
const SHIPPED_NOTICES = new Map<string, { name: string; iconSlug: string; access: string }>([
  ['toolkit:gmail', { name: 'Gmail', iconSlug: 'gmail', access: 'Gamut will be able to read, send, change and delete your email, change Gmail settings such as filters and signatures, and see your contacts and Google profile details, so your agents can do things like summarize your inbox or draft a reply. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googlecalendar', { name: 'Google Calendar', iconSlug: 'googlecalendar', access: 'Gamut will be able to see, change, share and delete your calendars and events, so your agents can do things like find a free time or book a meeting. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googledrive', { name: 'Google Drive', iconSlug: 'googledrive', access: 'Gamut will be able to see, create, change, share and delete all files in your Google Drive, so your agents can do things like find a document or save a report to a folder. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googlesheets', { name: 'Google Sheets', iconSlug: 'googlesheets', access: 'Gamut will be able to see, create, change and delete your spreadsheets and all other files in your Google Drive, so your agents can do things like analyze a spreadsheet or add new rows. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googledocs', { name: 'Google Docs', iconSlug: 'googledocs', access: 'Gamut will be able to see, create, change and delete your documents and all other files in your Google Drive, so your agents can do things like summarize a document or write a first draft. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googleslides', { name: 'Google Slides', iconSlug: 'googleslides', access: 'Gamut will be able to see, create, change and delete your presentations and all other files in your Google Drive, so your agents can do things like build a presentation or update a slide. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googlemeet', { name: 'Google Meet', iconSlug: 'googlemeet', access: 'Gamut will be able to create meetings, change your meeting settings, and see meeting details such as who joined, recordings and transcripts, so your agents can do things like set up a meeting link or check who attended. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googletasks', { name: 'Google Tasks', iconSlug: 'googletasks', access: 'Gamut will be able to see, create, change and delete your tasks and task lists, so your agents can do things like add a to-do or list what is due this week. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:youtube', { name: 'YouTube', iconSlug: 'youtube', access: 'Gamut will be able to see and manage your YouTube channel, including uploading, changing and deleting videos, playlists, comments and captions, and seeing your channel analytics, so your agents can do things like upload a video or reply to a comment. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googleads', { name: 'Google Ads', iconSlug: 'googleads', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Ads data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:google_analytics', { name: 'Google Analytics', iconSlug: 'google_analytics', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Analytics data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googlebigquery', { name: 'Google BigQuery', iconSlug: 'googlebigquery', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google BigQuery data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:google_search_console', { name: 'Google Search Console', iconSlug: 'google_search_console', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Search Console data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:notebook_lm', { name: 'NotebookLM Enterprise', iconSlug: 'notebook_lm', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your NotebookLM Enterprise data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:google_classroom', { name: 'Google Classroom', iconSlug: 'google_classroom', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Classroom data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googlephotos', { name: 'Google Photos', iconSlug: 'googlephotos', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Photos data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:googlesuper', { name: 'Google Super', iconSlug: 'googlesuper', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Super data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
  ['toolkit:google_maps', { name: 'Google Maps', iconSlug: 'google_maps', access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Maps data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.' }],
])

const GOOGLE_FRAME = {
  signInWith: 'Google',
  sharing: 'Any of this data an agent needs is shared with the AI model you use and the company that provides it.',
  links: [
    { text: 'Privacy policy', href: 'https://www.gamut.so/pages/privacy-policy' },
    { text: 'How to disconnect and delete your data', href: 'https://www.gamut.so/docs/connections/google-data' },
  ],
}

describe('getConnectNotice', () => {
  it.each(EVERY_SERVICE)('shows %s exactly the notice that shipped, or none', (key, service) => {
    const shipped = SHIPPED_NOTICES.get(key)
    const notice = getConnectNotice(service)
    if (!shipped) return expect(notice).toBeNull()
    const { terms, ...rest } = notice!
    expect(rest).toEqual({ ...shipped, ...GOOGLE_FRAME })
    // Only YouTube's API policy asks for terms; checked word for word below.
    expect(terms === undefined).toBe(key !== 'toolkit:youtube')
  })

  // The catalog grows by hand. A new Google service must not reach Google's
  // consent page without the notice Google's User Data Policy asks for.
  it('gives every Google service in the catalog a notice', () => {
    const callsGoogle = ({ slug }: { slug: string }) =>
      (TOOLKIT_ALLOWED_HOSTS[slug] ?? []).some((host) => matchesHostPatterns(host, ['*.googleapis.com']))
    const looksGoogle = ({ slug, category }: { slug: string; category: string }) =>
      /google|gmail|youtube|notebook_lm/.test(slug) || category === 'Google Workspace'
    const withoutNotice = SUPPORTED_PROVIDERS
      .filter((provider) => callsGoogle(provider) || looksGoogle(provider))
      .filter((provider) => !provider.connectNotice)
      .map(({ slug }) => slug)
    expect(withoutNotice).toEqual([])
    // And Google's notice only where the login really is Google's.
    const signsInWithGoogle = SUPPORTED_PROVIDERS.filter((provider) => provider.connectNotice?.signInWith === 'Google')
    expect(signsInWithGoogle.map(({ slug }) => slug)).toEqual(SUPPORTED_PROVIDERS.filter(callsGoogle).map(({ slug }) => slug))
  })

  it('names each service by its catalog name in the generic wording', () => {
    for (const provider of SUPPORTED_PROVIDERS) {
      const access = provider.connectNotice?.access
      if (access?.startsWith('Gamut will get the permissions listed')) expect(access).toContain(`your ${provider.displayName} data`)
    }
  })

  it('promises nothing about training, retention or deletion', () => {
    for (const [, service] of EVERY_SERVICE) {
      const notice = getConnectNotice(service)
      if (notice) expect(`${notice.access} ${notice.sharing} ${plainText(notice.terms ?? [])}`).not.toMatch(/\b(train|retain|retention|never|private|secure)/i)
    }
  })
})

// YouTube API Services Developer Policies III.A.1, III.A.2 and III.D.2 (SUP-1916).
describe('the YouTube notice', () => {
  const youtube = getConnectNotice({ toolkit: 'youtube' })!

  it('names YouTube API Services, the terms agreed to, and where to remove access', () => {
    expect(plainText(youtube.terms!)).toBe(
      'This connection uses YouTube API Services. '
      + 'By continuing, you agree to the YouTube Terms of Service and Gamut’s privacy policy. '
      + 'The Google Privacy Policy also applies. '
      + 'You can remove Gamut’s access at any time, in Gamut or from Google’s security settings.',
    )
    expect(links(youtube.terms!)).toEqual([
      ['YouTube Terms of Service', 'https://www.youtube.com/t/terms'],
      ['Gamut’s privacy policy', 'https://www.gamut.so/pages/privacy-policy'],
      ['Google Privacy Policy', 'https://www.google.com/policies/privacy'],
      ['Google’s security settings', 'https://security.google.com/settings/security/permissions'],
    ])
  })

  // Deleting stored YouTube data on a deadline is not shipped, so no deadline is promised.
  it('states no deletion deadline', () => {
    expect(`${youtube.access} ${youtube.sharing} ${plainText(youtube.terms!)}`).not.toMatch(/\b(days?|hours?|weeks?|within|delet(e|ed|ion) (it|your data))\b/i)
  })
})
