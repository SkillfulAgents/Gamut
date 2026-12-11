// @libsql-must-pass
/**
 * What a user's policies decide for real requests, end to end: the provider's
 * permission map classifies the request (matchScopes, as the proxy calls it),
 * and the resolver reads the account's saved policies and the user's global
 * default from the database. The cases are the ones SUP-1907 names: Facebook
 * Pages reading versus publishing or deleting a post, Google Ads reporting
 * versus campaign changes and removal, shared scopes and shared endpoints, and
 * requests no map recognises.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { apiScopePolicies, connectedAccounts } from '@shared/lib/db/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('@shared/lib/db', () => ({
  get db() { return testDb },
}))

import { updateUserSettings } from '@shared/lib/services/user-settings-service'
import { resolveApiPolicy, type PolicyDecision } from './policy-resolver'
import { LABEL_DEFAULT_BASELINE } from './policy-sentinels'
import { getScopeDescriptors } from './scope-catalog'
import { SCOPE_MAPS } from './scope-maps'
import { isValidApiScope, matchScopes } from './scope-matcher'

const USER = 'user-1'

async function connect(toolkit: string): Promise<string> {
  const id = randomUUID()
  const now = new Date()
  await testDb.insert(connectedAccounts).values({
    id, providerConnectionId: `conn-${id}`, toolkitSlug: toolkit, displayName: toolkit, createdAt: now, updatedAt: now,
  }).run()
  return id
}

/** What the permissions editor saves: the account's whole policy set. */
async function savePolicies(accountId: string, policies: Record<string, PolicyDecision>): Promise<void> {
  const now = new Date()
  for (const [scope, decision] of Object.entries(policies)) {
    expect(isValidApiScope(toolkitOf.get(accountId), scope), scope).toBe(true)
    await testDb.insert(apiScopePolicies).values({ id: randomUUID(), accountId, scope, decision, createdAt: now, updatedAt: now }).run()
  }
}

/** The editor's starting point, saved: reads allowed, writes reviewed, destructive calls blocked. */
const BASELINE = {
  '*read': LABEL_DEFAULT_BASELINE.read,
  '*write': LABEL_DEFAULT_BASELINE.write,
  '*destructive': LABEL_DEFAULT_BASELINE.destructive,
} as const

const toolkitOf = new Map<string, string>()

async function account(toolkit: string, policies: Record<string, PolicyDecision> = {}): Promise<string> {
  const id = await connect(toolkit)
  toolkitOf.set(id, toolkit)
  await savePolicies(id, policies)
  return id
}

async function decide(accountId: string, method: string, path: string, body?: string) {
  const toolkit = toolkitOf.get(accountId)!
  const bytes = body === undefined ? null : (new TextEncoder().encode(body).buffer as ArrayBuffer)
  const match = matchScopes(toolkit, method, path, SCOPE_MAPS[toolkit].apiHost, bytes)
  return resolveApiPolicy(accountId, match, USER, toolkit)
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  toolkitOf.clear()
})

afterEach(async () => {
  await handle.close()
})

describe('Facebook Pages', () => {
  const PAGE = '/v21.0/1234567890'
  const POST = '/v21.0/1234567890_9876543210'

  it('reads posts, reviews publishing, and never auto-allows a delete under the editor defaults', async () => {
    const id = await account('facebook', BASELINE)

    expect(await decide(id, 'GET', `${PAGE}/feed`)).toMatchObject({ decision: 'allow', resolvedFrom: 'account_label_default' })
    expect((await decide(id, 'GET', `${PAGE}/published_posts`)).decision).toBe('allow')
    expect((await decide(id, 'POST', `${PAGE}/feed`)).decision).toBe('review')
    expect((await decide(id, 'POST', `${PAGE}/photos`)).decision).toBe('review')
    // DELETE /{object-id} deletes a post, comment, ad, or business user: the keys disagree, so review.
    expect(await decide(id, 'DELETE', POST)).toMatchObject({ decision: 'review', endpointAmbiguous: true })
  })

  it('lets a user allow publishing without allowing deletes, and block publishing outright', async () => {
    const allowed = await account('facebook', { ...BASELINE, pages_manage_posts: 'allow' })
    expect(await decide(allowed, 'POST', `${PAGE}/feed`)).toMatchObject({ decision: 'allow', resolvedFrom: 'scope_policy' })
    expect((await decide(allowed, 'DELETE', POST)).decision).toBe('review')

    const blocked = await account('facebook', { ...BASELINE, pages_manage_posts: 'block' })
    expect((await decide(blocked, 'POST', `${PAGE}/feed`)).decision).toBe('block')
    expect((await decide(blocked, 'GET', `${PAGE}/feed`)).decision).toBe('allow')
  })

  it('reading one object needs every read key it could be to agree', async () => {
    const id = await account('facebook', { ...BASELINE, ads_read: 'block' })
    // GET /{object-id} could read a post or an ad; the user blocked ad reads.
    expect(await decide(id, 'GET', POST)).toMatchObject({ decision: 'review', endpointAmbiguous: true })
  })

  it('a feed either read scope grants follows the more permissive of the two', async () => {
    const one = await account('facebook', { pages_read_engagement: 'block', pages_read_user_content: 'allow' })
    expect((await decide(one, 'GET', `${PAGE}/feed`)).decision).toBe('allow')
    const both = await account('facebook', { pages_read_engagement: 'block', pages_read_user_content: 'block' })
    expect((await decide(both, 'GET', `${PAGE}/feed`)).decision).toBe('block')
  })
})

describe('Google Ads', () => {
  const CUSTOMER = '/v26/customers/1234567890'

  it('allows reporting and keeps campaign changes and removal apart under the editor defaults', async () => {
    const id = await account('googleads', BASELINE)

    expect(await decide(id, 'POST', `${CUSTOMER}/googleAds:search`, '{"query":"SELECT campaign.id FROM campaign"}'))
      .toMatchObject({ decision: 'allow', matchedScopes: ['reports.read'] })
    expect((await decide(id, 'POST', `${CUSTOMER}/googleAds:searchStream`)).decision).toBe('allow')
    // campaigns:mutate creates, updates, or removes: write is reviewed, removal blocked, so review.
    expect(await decide(id, 'POST', `${CUSTOMER}/campaigns:mutate`)).toMatchObject({ decision: 'review', endpointAmbiguous: true })
    // An update-only service has no removal to guard.
    expect((await decide(id, 'POST', `${CUSTOMER}/smartCampaignSettings:mutate`)).decision).toBe('review')
  })

  it('never lets a write allow reach removal on a shared mutate endpoint', async () => {
    const write = await account('googleads', { ...BASELINE, 'campaigns.write': 'allow' })
    expect((await decide(write, 'POST', `${CUSTOMER}/campaigns:mutate`)).decision).toBe('review')
    expect(await decide(write, 'POST', `${CUSTOMER}/smartCampaignSettings:mutate`))
      .toMatchObject({ decision: 'allow', resolvedFrom: 'scope_policy' })

    const both = await account('googleads', { ...BASELINE, 'campaigns.write': 'allow', 'items.remove': 'allow' })
    expect((await decide(both, 'POST', `${CUSTOMER}/campaigns:mutate`)).decision).toBe('allow')

    const none = await account('googleads', { ...BASELINE, 'campaigns.write': 'block' })
    expect((await decide(none, 'POST', `${CUSTOMER}/campaigns:mutate`)).decision).toBe('block')
  })

  it('blocks reporting when the user blocks it, without touching changes', async () => {
    const id = await account('googleads', { ...BASELINE, 'reports.read': 'block' })
    expect((await decide(id, 'POST', `${CUSTOMER}/googleAds:search`)).decision).toBe('block')
    expect((await decide(id, 'POST', `${CUSTOMER}/adGroups:mutate`)).decision).toBe('review')
  })
})

describe('requests no map recognises', () => {
  it('follow the account default, else the global default', async () => {
    await updateUserSettings(USER, { defaultApiPolicy: 'block' })

    const plain = await account('googleads', BASELINE)
    expect(await decide(plain, 'POST', '/v26/customers/1234567890/campaigns:frobnicate'))
      .toMatchObject({ decision: 'block', resolvedFrom: 'global_default', matchedScopes: [] })

    const withDefault = await account('facebook', { ...BASELINE, '*': 'review' })
    expect(await decide(withDefault, 'DELETE', '/v21.0/me/permissions'))
      .toMatchObject({ decision: 'review', resolvedFrom: 'account_default' })
  })
})

describe('the editor and the proxy agree', () => {
  it.each(['facebook', 'googleads'])('%s: every key a request can match is one the editor lists, with a label', (toolkit) => {
    const listed = new Map(getScopeDescriptors(toolkit).map((d) => [d.scope, d]))
    for (const entry of SCOPE_MAPS[toolkit].scopeMap) {
      for (const scope of entry.sufficientScopes) {
        expect(listed.get(scope)?.label, `${toolkit} ${entry.method} ${entry.pathPattern} ${scope}`).toMatch(/^(read|write|destructive)$/)
        expect(listed.get(scope)?.description).not.toBe('')
      }
    }
  })
})
