import { describe, expect, it } from 'vitest'
import { SUPPORTED_PROVIDERS } from '@shared/lib/account-providers/service-catalog'
import { TOOLKIT_ALLOWED_HOSTS, matchesHostPatterns } from '@shared/lib/proxy/allowed-hosts'
import { getGoogleAccessNotice } from './google-access-notice'

const WORDED = ['gmail', 'googlecalendar', 'googledrive', 'googlesheets', 'googledocs', 'googleslides', 'googlemeet', 'googletasks', 'youtube']

describe('getGoogleAccessNotice', () => {
  // The catalog grows by hand. A new Google service must not reach Google's login without the notice.
  it('covers exactly the catalog services whose API is Google\'s', () => {
    const callsGoogle = (slug: string) =>
      (TOOLKIT_ALLOWED_HOSTS[slug] ?? []).some((host) => matchesHostPatterns(host, ['*.googleapis.com']))
    const slugs = SUPPORTED_PROVIDERS.map((provider) => provider.slug)
    expect(slugs.filter((slug) => getGoogleAccessNotice({ toolkit: slug }))).toEqual(slugs.filter(callsGoogle))
    expect(slugs.filter(callsGoogle)).toEqual(expect.arrayContaining([...WORDED, 'google_maps', 'notebook_lm', 'googlesuper']))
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
      if (notice) expect(`${notice.access} ${notice.sharing}`).not.toMatch(/\b(train|retain|retention|never|private|secure)/i)
    }
  })
})
