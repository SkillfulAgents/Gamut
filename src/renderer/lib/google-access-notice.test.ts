import { describe, expect, it } from 'vitest'
import { SUPPORTED_PROVIDERS } from '@shared/lib/account-providers/service-catalog'
import { TOOLKIT_ALLOWED_HOSTS, matchesHostPatterns } from '@shared/lib/proxy/allowed-hosts'
import { getGoogleAccessNotice, type NoticePart } from './google-access-notice'

const WORDED = ['gmail', 'googlecalendar', 'googledrive', 'googlesheets', 'googledocs', 'googleslides', 'googlemeet', 'googletasks']

const plainText = (parts: readonly NoticePart[]) => parts.map((part) => (typeof part === 'string' ? part : part.text)).join('')
const links = (parts: readonly NoticePart[]) => parts.flatMap((part) => (typeof part === 'string' ? [] : [[part.text, part.href]]))

describe('getGoogleAccessNotice', () => {
  // The catalog grows by hand. A new Google service must not reach Google's login without the notice.
  it('covers exactly the catalog services whose API is Google\'s', () => {
    const callsGoogle = (slug: string) =>
      (TOOLKIT_ALLOWED_HOSTS[slug] ?? []).some((host) => matchesHostPatterns(host, ['*.googleapis.com']))
    const slugs = SUPPORTED_PROVIDERS.map((provider) => provider.slug)
    expect(slugs.filter((slug) => getGoogleAccessNotice({ toolkit: slug }))).toEqual(slugs.filter(callsGoogle))
    expect(slugs.filter(callsGoogle)).toEqual(expect.arrayContaining([...WORDED, 'youtube', 'google_maps', 'notebook_lm', 'googlesuper']))
  })

  it('says what each main service opens up, in its own words', () => {
    const generic = getGoogleAccessNotice({ toolkit: 'googleads' })!
    const texts = WORDED.map((toolkit) => getGoogleAccessNotice({ toolkit })!.access)
    expect(new Set(texts).size).toBe(WORDED.length)
    for (const text of texts) {
      expect(text).toMatch(/^Gamut will be able to /)
      expect(text).toContain('so your agents can do things like')
      expect(text).not.toBe(generic.access)
    }
    // These three ask for all of Drive, not only their own kind of file.
    for (const toolkit of ['googlesheets', 'googledocs', 'googleslides']) {
      expect(getGoogleAccessNotice({ toolkit })!.access).toContain('all other files in your Google Drive')
    }
  })

  it('names the service in the generic wording', () => {
    const notice = getGoogleAccessNotice({ toolkit: 'google_analytics' })!
    expect(notice.name).toBe('Google Analytics')
    expect(notice.access).toContain('Google Analytics')
  })

  it('covers an MCP server on Google\'s own hosts, and no other', () => {
    expect(getGoogleAccessNotice({ mcpUrl: 'https://bigquery.googleapis.com/mcp', name: 'Warehouse' }))
      .toMatchObject({ name: 'Warehouse', iconSlug: 'bigquery' })
    expect(getGoogleAccessNotice({ mcpUrl: 'https://calendarmcp.googleapis.com/mcp/v1', name: 'Calendar' }))
      .toMatchObject({ name: 'Calendar', iconSlug: 'google' })
    for (const mcpUrl of ['https://mcp.linear.app/mcp', 'https://googleapis.com.evil.test/mcp', 'https://notgoogleapis.com/mcp', 'not a url', '']) {
      expect(getGoogleAccessNotice({ mcpUrl, name: 'Other' })).toBeNull()
    }
  })

  it('promises nothing about training, retention or deletion', () => {
    for (const { slug } of SUPPORTED_PROVIDERS) {
      const notice = getGoogleAccessNotice({ toolkit: slug })
      if (notice) expect(`${notice.access} ${notice.sharing} ${plainText(notice.terms ?? [])}`).not.toMatch(/\b(train|retain|retention|never|private|secure)/i)
    }
  })
})

// YouTube API Services Developer Policies III.A.1, III.A.2 and III.D.2 (SUP-1916).
describe('the YouTube notice', () => {
  const youtube = getGoogleAccessNotice({ toolkit: 'youtube' })!

  it('says what Gamut and the agents can see and change', () => {
    expect(youtube).toMatchObject({ name: 'YouTube', iconSlug: 'youtube' })
    expect(youtube.access).toBe(
      'Gamut will be able to see and manage your YouTube channel, including uploading, changing and deleting videos, playlists, comments and captions, '
      + 'and seeing your channel analytics, so your agents can do things like upload a video or reply to a comment. '
      + 'Gamut also sees the email address of the Google account you choose.',
    )
  })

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

  it('says the same as every other Google service about who the data is shared with', () => {
    expect(youtube.sharing).toBe(getGoogleAccessNotice({ toolkit: 'gmail' })!.sharing)
  })

  // Deleting stored YouTube data on a deadline is not shipped, so no deadline is promised.
  it('states no deletion deadline', () => {
    expect(`${youtube.access} ${youtube.sharing} ${plainText(youtube.terms!)}`).not.toMatch(/\b(days?|hours?|weeks?|within|delet(e|ed|ion) (it|your data))\b/i)
  })

  // The wording below is what shipped with SUP-1891. Only YouTube's notice changed.
  it('leaves every other Google notice exactly as it was', () => {
    const sharing = 'Any of this data an agent needs is shared with the AI model you use and the company that provides it.'
    expect(getGoogleAccessNotice({ toolkit: 'gmail' })).toEqual({
      name: 'Gmail',
      iconSlug: 'gmail',
      access: 'Gamut will be able to read, send, change and delete your email, change Gmail settings such as filters and signatures, and see your contacts and Google profile details, so your agents can do things like summarize your inbox or draft a reply. Gamut also sees the email address of the Google account you choose.',
      sharing,
    })
    expect(getGoogleAccessNotice({ toolkit: 'googlecalendar' })).toEqual({
      name: 'Google Calendar',
      iconSlug: 'googlecalendar',
      access: 'Gamut will be able to see, change, share and delete your calendars and events, so your agents can do things like find a free time or book a meeting. Gamut also sees the email address of the Google account you choose.',
      sharing,
    })
    expect(getGoogleAccessNotice({ toolkit: 'googleads' })).toEqual({
      name: 'Google Ads',
      iconSlug: 'googleads',
      access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Google Ads data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it. Gamut also sees the email address of the Google account you choose.',
      sharing,
    })
    expect(getGoogleAccessNotice({ mcpUrl: 'https://bigquery.googleapis.com/mcp', name: 'Warehouse' })).toEqual({
      name: 'Warehouse',
      iconSlug: 'bigquery',
      access: 'Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your Warehouse data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it.',
      sharing,
    })
    for (const { slug } of SUPPORTED_PROVIDERS) {
      if (slug !== 'youtube') expect(getGoogleAccessNotice({ toolkit: slug }) ?? {}).not.toHaveProperty('terms')
    }
  })
})
