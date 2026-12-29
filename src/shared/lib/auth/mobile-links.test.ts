import { describe, it, expect } from 'vitest'
import { buildDeepLink, canPairWithAndroidLink, hostedOrigin } from './mobile-links'

const deploymentUrl = 'https://team.ongamut.so'
const pairing = { deploymentUrl, token: 'mp_test', expiresAt: '', androidAppLinks: true }

describe('hosted Android pairing links', () => {
  it('targets the workspace and keeps the code out of the HTTP request', () => {
    const link = new URL(buildDeepLink(pairing, true))
    expect(link.origin).toEqual(deploymentUrl)
    expect(link.pathname).toEqual('/api/auth/mobile/connect')
    expect(link.search).toBe('')
    expect(link.hash).toBe('#v=1&token=mp_test')
    expect(buildDeepLink({ ...pairing, deploymentUrl: deploymentUrl + '/' }, true)).toBe(link.href)
    expect(buildDeepLink({ ...pairing, token: 'mp_+&' }, true)).toContain('token=mp_%2B%26')
  })

  it('retains the iOS wire format and requires explicit activation by a new server', () => {
    const custom = 'gamut://connect?v=1&url=https%3A%2F%2Fteam.ongamut.so&token=mp_test'
    expect(buildDeepLink(pairing, false)).toBe(custom)
    expect(buildDeepLink({ ...pairing, androidAppLinks: undefined }, true)).toBe(custom)
    expect(buildDeepLink({ ...pairing, androidAppLinks: false }, true)).toBe(custom)
  })

  it.each([
    'https://office.example.com', 'https://ongamut.so', 'https://nested.team.ongamut.so',
    'https://foo.ongamutstaging.com', 'http://team.ongamut.so', 'http://localhost:3000',
    'https://name@team.ongamut.so', 'https://team.ongamut.so:443', 'https://team.ongamut.so.evil.test',
    'https://team.ongamut.so/path', 'https://team.ongamut.so?q=x', 'https://team.ongamut.so#x',
    'https://-team.ongamut.so', 'https://team-.ongamut.so', 'https://wrong-ongamut.so',
  ])('keeps %s out of hosted pairing', value => {
    const other = { ...pairing, deploymentUrl: value }
    expect(hostedOrigin(value)).toBeUndefined()
    expect(canPairWithAndroidLink(other)).toBe(false)
    expect(buildDeepLink(other, true)).toBe(buildDeepLink(other, false))
    expect(buildDeepLink(other, true)).toMatch(/^gamut:\/\/connect\?/)
  })
})
