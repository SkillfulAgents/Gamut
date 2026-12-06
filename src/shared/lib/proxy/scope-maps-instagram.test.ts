import { describe, it, expect } from 'vitest'
import { SCOPE_MAPS } from './scope-maps'
import { matchScopes } from './scope-matcher'
import { getScopeLabel } from './scope-metadata'

// The scopes Composio's instagram toolkit requests (Instagram API with Instagram Login).
// The approval panel lists allScopes, so these must be the scopes the connection holds.
const COMPOSIO_INSTAGRAM_SCOPES = [
  'instagram_business_basic',
  'instagram_business_content_publish',
  'instagram_business_manage_comments',
  'instagram_business_manage_insights',
  'instagram_business_manage_messages',
]

describe('instagram scope map', () => {
  it('uses and declares exactly the scopes the connection is granted', () => {
    const used = new Set(SCOPE_MAPS.instagram.scopeMap.flatMap((r) => r.sufficientScopes))
    expect([...used].sort()).toEqual(COMPOSIO_INSTAGRAM_SCOPES)
    expect([...(SCOPE_MAPS.instagram.allScopes as string[])].sort()).toEqual(COMPOSIO_INSTAGRAM_SCOPES)
  })

  it('labels messages write, so sending a DM is not covered by allowing reads', () => {
    expect(getScopeLabel('instagram', 'instagram_business_manage_messages')).toBe('write')
  })

  it.each([
    ['GET', '/me/conversations'],
    ['GET', '/17841400000000000/messages'],
    ['POST', '/17841400000000000/messages'],
    ['GET', '/17841400000000000/messenger_profile'],
    ['POST', '/17841400000000000/messenger_profile'],
    ['DELETE', '/17841400000000000/messenger_profile'],
  ])('puts direct messages under the messages scope: %s %s', (method, path) => {
    expect(matchScopes('instagram', method, path).scopes).toEqual(['instagram_business_manage_messages'])
  })
})
