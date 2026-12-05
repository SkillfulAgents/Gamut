import { describe, it, expect } from 'vitest'
import { GOOGLE_SUPER_MEMBERS, SCOPE_MAPS } from './scope-maps'
import { SCOPE_MAP_PROBES } from './scope-map-probes'
import { matchScopes } from './scope-matcher'

describe('SCOPE_MAP_PROBES', () => {
  it('names only providers that have a scope map', () => {
    expect(Object.keys(SCOPE_MAP_PROBES).filter((p) => !SCOPE_MAPS[p])).toEqual([])
  })

  describe.each(Object.entries(SCOPE_MAP_PROBES))('%s', (provider, probes) => {
    it('has a probe that matches nothing, so unknown calls keep the account default', () => {
      expect(probes.some((p) => p.expectScopes.length === 0)).toBe(true)
    })

    it.each(probes.map((p) => [`${p.method} ${p.path}${p.note ? ` (${p.note})` : ''}`, p] as const))(
      '%s',
      (_name, probe) => {
        const host = probe.host ?? (SCOPE_MAPS[provider].apiHost.includes('*') ? undefined : SCOPE_MAPS[provider].apiHost)
        const body = probe.body !== undefined ? (new TextEncoder().encode(probe.body).buffer as ArrayBuffer) : null
        const result = matchScopes(provider, probe.method, probe.path, host, body)
        expect([...result.scopes].sort()).toEqual([...probe.expectScopes].sort())
        if (probe.expectAmbiguous !== undefined) expect(!!result.endpointAmbiguous).toBe(probe.expectAmbiguous)
      },
    )
  })
})

describe('googlesuper', () => {
  // Every member's own requests, plus one request shaped like each member endpoint.
  const requests = GOOGLE_SUPER_MEMBERS.flatMap((member) => [
    ...(SCOPE_MAP_PROBES[member] ?? []).map((p) => ({ member, method: p.method, path: p.path, body: p.body })),
    ...SCOPE_MAPS[member].scopeMap.map((e) => ({
      member,
      method: e.method === '*' ? 'POST' : e.method,
      path: e.pathPattern.replaceAll('*', 'zz9'),
      body: undefined,
    })),
  ])

  it('classifies every member request as the member does, so one call is governed alike from either account', () => {
    for (const { member, method, path, body } of requests) {
      const bytes = body !== undefined ? (new TextEncoder().encode(body).buffer as ArrayBuffer) : null
      const own = matchScopes(member, method, path, SCOPE_MAPS[member].apiHost, bytes)
      const composed = matchScopes('googlesuper', method, path, SCOPE_MAPS[member].apiHost, bytes)
      expect({ scopes: [...composed.scopes].sort(), ambiguous: !!composed.endpointAmbiguous }, `${member} ${method} ${path}`)
        .toEqual({ scopes: [...own.scopes].sort(), ambiguous: !!own.endpointAmbiguous })
    }
  })
})
