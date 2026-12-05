/**
 * Validate a staged permission spec against the real scope matcher.
 *
 * Installs the spec's map and metadata in memory, then checks the invariants a
 * map must hold before it is assembled: hosts the proxy allows, keys declared
 * and labeled, no read key that unlocks a mutating method, no endpoint that a
 * more specific one shadows, and every probe classified as the spec says.
 *
 * Usage:
 *   npx tsx scripts/permission-maps/validate-spec.ts <slug | path.json> [...more] [--json]
 * Exits 1 when any spec has an error. Warnings are for the author and reviewers.
 */
import { existsSync, readFileSync } from 'fs'
import { resolve, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import { SUPPORTED_PROVIDERS } from '../../src/shared/lib/account-providers/service-catalog'
import { TOOLKIT_ALLOWED_HOSTS, isHostAllowed } from '../../src/shared/lib/proxy/allowed-hosts'
import { SCOPE_MAPS, type ProviderScopeMap } from '../../src/shared/lib/proxy/scope-maps'
import { SCOPE_METADATA, type ScopeMeta } from '../../src/shared/lib/proxy/scope-metadata'
import { matchScopes } from '../../src/shared/lib/proxy/scope-matcher'
import { permissionSpecSchema, type PermissionSpec } from './spec-schema'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const SPECS_DIR = resolve(__dirname, '../.permission-specs')

const MUTATING = new Set(['DELETE', 'PUT', 'PATCH'])

export interface ValidationReport {
  provider: string
  errors: string[]
  warnings: string[]
  info: string[]
  stats: { keys: number; endpoints: number; probes: number; labels: Record<string, number> }
}

export function specPath(arg: string): string {
  return arg.endsWith('.json') ? resolve(arg) : resolve(SPECS_DIR, `${arg}.json`)
}

export function loadSpec(path: string): PermissionSpec {
  return permissionSpecSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/** The scope-map entry and metadata a spec becomes. */
export function buildFromSpec(spec: PermissionSpec): { map: ProviderScopeMap; meta: Record<string, ScopeMeta> } {
  const map: ProviderScopeMap = {
    provider: spec.provider,
    apiHost: spec.apiHost,
    basePath: spec.basePath,
    allScopes: spec.scopes.map((s) => s.key),
    scopeMap: spec.endpoints.map((e) => ({
      method: e.method,
      pathPattern: e.pathPattern,
      sufficientScopes: e.sufficientScopes,
      description: e.description,
    })),
    ...(spec.scopeFallbacks?.length ? { scopeFallbacks: spec.scopeFallbacks } : {}),
  }
  const meta: Record<string, ScopeMeta> = {}
  for (const s of spec.scopes) meta[s.key] = { description: s.description, label: s.label }
  return { map, meta }
}

/** A concrete path the pattern matches, for checking that no other entry shadows it. */
function samplePath(pattern: string): string {
  return pattern.replace(/\*/g, 'zz9')
}

export function validateSpec(spec: PermissionSpec, fileSlug?: string): ValidationReport {
  const errors: string[] = []
  const warnings: string[] = []
  const info: string[] = []
  const slug = spec.provider
  const labels: Record<string, number> = { read: 0, write: 0, destructive: 0 }

  if (fileSlug && fileSlug !== slug) errors.push(`file is named ${fileSlug}.json but provider is "${slug}"`)
  if (!SUPPORTED_PROVIDERS.some((p) => p.slug === slug)) errors.push(`"${slug}" is not a slug in SUPPORTED_PROVIDERS`)

  const allowed = TOOLKIT_ALLOWED_HOSTS[slug] ?? []
  if (allowed.length === 0) errors.push(`TOOLKIT_ALLOWED_HOSTS has no entry for "${slug}"`)
  else if (!allowed.includes(spec.apiHost) && !isHostAllowed(slug, spec.apiHost)) {
    errors.push(`apiHost "${spec.apiHost}" is not in TOOLKIT_ALLOWED_HOSTS.${slug} (${allowed.join(', ')})`)
  }
  for (const fallback of spec.scopeFallbacks ?? []) {
    if (!SCOPE_MAPS[fallback]) errors.push(`scopeFallbacks names "${fallback}", which has no scope map`)
  }

  // ── Keys ──────────────────────────────────────────────────────────────────
  const keys = new Map<string, PermissionSpec['scopes'][number]>()
  for (const s of spec.scopes) {
    if (keys.has(s.key)) errors.push(`key "${s.key}" is declared twice`)
    if (/\s/.test(s.key)) errors.push(`key "${s.key}" contains whitespace`)
    keys.set(s.key, s)
    labels[s.label]++
  }
  const labelOf = (key: string) => keys.get(key)?.label

  // ── Endpoints ─────────────────────────────────────────────────────────────
  const used = new Set<string>()
  const seen = new Map<string, string[]>()
  const wordingByKeys = new Map<string, string>()
  for (const e of spec.endpoints) {
    const where = `${e.method} ${e.pathPattern}`
    const p = e.pathPattern
    if (p.includes('?')) errors.push(`${where}: a pattern has no query string`)
    if (/[{}]/.test(p)) errors.push(`${where}: write path parameters as *, not {param}`)
    if (p.split('/').some((seg) => seg.startsWith(':'))) errors.push(`${where}: write path parameters as *, not :param`)
    if (p.includes('**')) errors.push(`${where}: ** is not supported; * matches within one segment`)
    if (p.includes('//')) errors.push(`${where}: empty path segment (a single trailing / is fine: some APIs require it)`)
    if (new Set(e.sufficientScopes).size !== e.sufficientScopes.length) errors.push(`${where}: a key is listed twice`)

    for (const key of e.sufficientScopes) {
      used.add(key)
      if (!keys.has(key)) errors.push(`${where}: "${key}" is not a declared key`)
    }
    const entryLabels = e.sufficientScopes.map(labelOf).filter(Boolean)
    if (MUTATING.has(e.method) && entryLabels.includes('read')) {
      errors.push(`${where}: a read key unlocks a ${e.method} ("${e.sufficientScopes.filter((k) => labelOf(k) === 'read').join('", "')}")`)
    }
    if (e.method === 'POST' && entryLabels.length > 0 && entryLabels.every((l) => l === 'read')) {
      warnings.push(`${where}: only read keys on a POST: confirm it is a query (search, batch get, GraphQL query) — "${e.description}"`)
    }
    if (e.method === 'GET' && entryLabels.length > 0 && !entryLabels.includes('read')) {
      warnings.push(`${where}: a GET with no read key — confirm it changes state — "${e.description}"`)
    }
    if (e.method !== 'GET' && new Set(entryLabels).size > 1) {
      const order = ['read', 'write', 'destructive']
      const weakest = order.find((l) => entryLabels.includes(l as never))
      warnings.push(`${where}: keys of different labels; the most permissive policy wins, so this call is effectively "${weakest}"`)
    }

    const tie = `${e.method} ${e.pathPattern}`
    const descs = seen.get(tie) ?? []
    if (descs.includes(e.description)) errors.push(`${where}: duplicate entry "${e.description}"`)
    seen.set(tie, [...descs, e.description])
    if (!/^(Query|Mutation|Subscription): /.test(e.description)) {
      const keySet = `${tie} ${[...e.sufficientScopes].sort().join(' ')}`
      const sameKeys = wordingByKeys.get(keySet)
      if (sameKeys !== undefined && sameKeys !== e.description) {
        errors.push(`${where}: "${sameKeys}" has the same keys; give entries that share their keys one description, or the call loses its name for nothing`)
      }
      wordingByKeys.set(keySet, sameKeys ?? e.description)
    }
  }
  for (const [tie, descs] of seen) {
    if (descs.length < 2) continue
    const graphql = descs.every((d) => /^(Query|Mutation|Subscription): \w+ /.test(d))
    if (descs.some((d) => /^(Query|Mutation|Subscription):/.test(d)) && !graphql) {
      warnings.push(`${tie}: GraphQL entries must start "Query: field - " or "Mutation: field - " so the matcher can narrow by root field`)
    }
    info.push(`${tie}: ${descs.length} equally specific entries${graphql ? ' (GraphQL, narrowed by root field)' : ' — ambiguous: matched keys must agree, else review'}`)
  }
  for (const s of spec.scopes) {
    if (used.has(s.key)) continue
    if (s.kind === 'gamut') errors.push(`key "${s.key}" governs no endpoint; a Gamut key must control something`)
    else warnings.push(`key "${s.key}" governs no endpoint (fine for identity scopes like openid; otherwise map its endpoints)`)
  }

  // ── Install in memory and exercise the real matcher ───────────────────────
  const priorMap = SCOPE_MAPS[slug]
  const priorMeta = SCOPE_METADATA[slug]
  if (priorMap) warnings.push(`"${slug}" already has a scope map; this spec replaces it`)
  const { map, meta } = buildFromSpec(spec)
  SCOPE_MAPS[slug] = map
  SCOPE_METADATA[slug] = meta
  try {
    for (const e of spec.endpoints) {
      if (e.method === '*') continue
      const path = samplePath(e.pathPattern)
      const result = matchScopes(slug, e.method, path)
      const missing = e.sufficientScopes.filter((k) => !result.scopes.includes(k))
      if (!result.matched || missing.length > 0) {
        warnings.push(`${e.method} ${e.pathPattern}: shadowed — ${e.method} ${path} classifies as [${result.scopes.join(', ')}], not this entry`)
      }
    }

    const exercised = new Set<string>()
    let unmatchedProbe = false
    for (const probe of spec.probes) {
      const host = probe.host ?? (spec.apiHost.includes('*') ? undefined : spec.apiHost)
      if (probe.host && !isHostAllowed(slug, probe.host)) errors.push(`probe host "${probe.host}" is not allowed for ${slug}`)
      const body = probe.body !== undefined ? new TextEncoder().encode(probe.body).buffer as ArrayBuffer : null
      const result = matchScopes(slug, probe.method, probe.path, host, body)
      const got = [...result.scopes].sort()
      const want = [...probe.expectScopes].sort()
      const label = `probe ${probe.method} ${probe.path}${probe.note ? ` (${probe.note})` : ''}`
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        errors.push(`${label}: expected [${want.join(', ')}], got [${got.join(', ')}]${result.endpointDescription ? ` via "${result.endpointDescription}"` : ''}`)
      }
      if (probe.expectAmbiguous !== undefined && !!result.endpointAmbiguous !== probe.expectAmbiguous) {
        errors.push(`${label}: expected ambiguous=${probe.expectAmbiguous}, got ${!!result.endpointAmbiguous}`)
      }
      for (const k of probe.expectScopes) exercised.add(k)
      if (probe.expectScopes.length === 0) unmatchedProbe = true
    }
    if (!unmatchedProbe) errors.push('no probe expects an unrecognized request to match nothing (expectScopes: [])')
    for (const key of used) {
      if (!exercised.has(key)) errors.push(`key "${key}" is not exercised by any probe`)
    }
  } finally {
    if (priorMap) SCOPE_MAPS[slug] = priorMap
    else delete SCOPE_MAPS[slug]
    if (priorMeta) SCOPE_METADATA[slug] = priorMeta
    else delete SCOPE_METADATA[slug]
  }

  // ── Neighbours on the same host ──────────────────────────────────────────
  const neighbours = Object.values(SCOPE_MAPS).filter((m) => m.provider !== slug && m.apiHost === spec.apiHost)
  if (neighbours.length > 0) {
    warnings.push(`apiHost "${spec.apiHost}" is also ${neighbours.map((m) => `${m.provider} (basePath "${m.basePath}")`).join(', ')}: give a distinct basePath, and run src/shared/lib/tools/bash/service-call.test.ts after assembly`)
  }

  return {
    provider: slug,
    errors,
    warnings,
    info,
    stats: { keys: spec.scopes.length, endpoints: spec.endpoints.length, probes: spec.probes.length, labels },
  }
}

function main() {
  const argv = process.argv.slice(2)
  const json = argv.includes('--json')
  const targets = argv.filter((a) => !a.startsWith('--'))
  if (targets.length === 0) {
    console.error('Usage: npx tsx scripts/permission-maps/validate-spec.ts <slug | path.json> [...] [--json]')
    process.exit(2)
  }
  const reports: ValidationReport[] = []
  for (const target of targets) {
    const path = specPath(target)
    const fileSlug = basename(path, '.json')
    if (!existsSync(path)) {
      reports.push({ provider: fileSlug, errors: [`no spec at ${path}`], warnings: [], info: [], stats: { keys: 0, endpoints: 0, probes: 0, labels: {} } })
      continue
    }
    try {
      reports.push(validateSpec(loadSpec(path), fileSlug))
    } catch (err) {
      reports.push({ provider: fileSlug, errors: [`unreadable spec: ${err instanceof Error ? err.message : String(err)}`], warnings: [], info: [], stats: { keys: 0, endpoints: 0, probes: 0, labels: {} } })
    }
  }
  if (json) {
    console.log(JSON.stringify(reports, null, 2))
  } else {
    for (const r of reports) {
      const s = r.stats
      console.log(`\n${r.provider}: ${s.keys} keys (read ${s.labels.read ?? 0}, write ${s.labels.write ?? 0}, destructive ${s.labels.destructive ?? 0}), ${s.endpoints} endpoints, ${s.probes} probes`)
      for (const e of r.errors) console.log(`  ERROR ${e}`)
      for (const w of r.warnings) console.log(`  WARN  ${w}`)
      for (const i of r.info) console.log(`  INFO  ${i}`)
      console.log(r.errors.length === 0 ? '  OK' : `  FAILED (${r.errors.length} errors)`)
    }
  }
  process.exit(reports.some((r) => r.errors.length > 0) ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
