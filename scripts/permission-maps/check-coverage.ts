/**
 * Static check: every account type the app offers has a permission map the
 * permissions editor and the proxy agree on.
 *
 *   - every SUPPORTED_PROVIDERS slug has a SCOPE_MAPS entry with endpoints;
 *     without one, the editor offers only an account-wide default
 *   - every SCOPE_MAPS entry belongs to a provider the catalog offers
 *   - every key in allScopes has a description and a read / write /
 *     destructive label, and the metadata names no other key
 *   - every endpoint's keys are declared, so each policy the editor shows is
 *     one the proxy can apply
 *   - no read key governs a DELETE, PUT, or PATCH: a user allowing reads
 *     would silently allow the change
 *   - path patterns use the matcher's syntax (`*`, no {param}, :param, or
 *     query string), and are full paths: a map with a base path has entries
 *     under it, since the proxy matches the path from the host root
 *
 * Runs in CI's lint job. To add or fix a map, follow
 * .claude/skills/permission-maps/SKILL.md.
 *
 * Usage: npm run check:permission-maps
 */
import { SUPPORTED_PROVIDERS } from '../../src/shared/lib/account-providers/service-catalog'
import { SCOPE_MAPS } from '../../src/shared/lib/proxy/scope-maps'
import { SCOPE_METADATA } from '../../src/shared/lib/proxy/scope-metadata'

const LABELS = new Set(['read', 'write', 'destructive'])
const MUTATING = new Set(['DELETE', 'PUT', 'PATCH'])

const problems: string[] = []
const report = (provider: string, problem: string) => problems.push(`${provider}: ${problem}`)

const catalog = new Set(SUPPORTED_PROVIDERS.map((p) => p.slug))

for (const { slug } of SUPPORTED_PROVIDERS) {
  const map = SCOPE_MAPS[slug]
  if (!map) report(slug, 'no permission map in src/shared/lib/proxy/scope-maps.ts')
  else if (map.scopeMap.length === 0) report(slug, 'its permission map has no endpoints')
}

for (const [provider, map] of Object.entries(SCOPE_MAPS)) {
  if (!catalog.has(provider)) report(provider, 'has a permission map but is not in SUPPORTED_PROVIDERS')
  if (map.provider !== provider) report(provider, `its map says provider "${map.provider}"`)

  const keys = Array.isArray(map.allScopes) ? map.allScopes : Object.values(map.allScopes).flat()
  const declared = new Set(keys)
  const meta = SCOPE_METADATA[provider] ?? {}
  if (keys.length === 0) report(provider, 'declares no keys')
  for (const key of declared) {
    const m = meta[key]
    if (!m?.description?.trim()) report(provider, `key "${key}" has no description in scope-metadata.ts`)
    if (!m?.label || !LABELS.has(m.label)) report(provider, `key "${key}" has no read / write / destructive label in scope-metadata.ts`)
  }
  for (const key of Object.keys(meta)) {
    if (!declared.has(key)) report(provider, `scope-metadata.ts describes "${key}", which allScopes does not declare`)
  }

  const base = map.basePath && map.basePath !== '/' ? map.basePath.replace(/^\//, '').split('/') : null
  if (base && !map.scopeMap.some((entry) => underBase(entry.pathPattern, base))) {
    report(provider, `no entry is under its basePath "${map.basePath}"; patterns are matched against the full path from the host root`)
  }

  for (const entry of map.scopeMap) {
    const where = `${entry.method} ${entry.pathPattern}`
    const pattern = entry.pathPattern
    if (!pattern.startsWith('/')) report(provider, `${where}: the pattern must start with /`)
    if (pattern.includes('?')) report(provider, `${where}: patterns match the path only, without a query string`)
    if (/[{}]/.test(pattern) || pattern.split('/').some((segment) => segment.startsWith(':'))) {
      report(provider, `${where}: write path parameters as *`)
    }
    if (entry.sufficientScopes.length === 0) report(provider, `${where}: names no key`)
    for (const key of entry.sufficientScopes) {
      if (!declared.has(key)) report(provider, `${where}: key "${key}" is not in allScopes, so the editor cannot show it`)
    }
    if (MUTATING.has(entry.method)) {
      const reads = entry.sufficientScopes.filter((key) => meta[key]?.label === 'read')
      if (reads.length > 0) report(provider, `${where}: read key ${reads.map((k) => `"${k}"`).join(', ')} would let a reads-allowed account make this change`)
    }
  }
}

/** Whether a pattern's leading segments can match the base path's (`/api/v*` covers `/api/v10`). */
function underBase(pattern: string, base: string[]): boolean {
  const segments = pattern.replace(/^\//, '').split('/')
  return base.every((literal, i) => {
    const segment = segments[i]
    if (segment === undefined) return false
    if (!segment.includes('*')) return segment === literal
    const expression = segment.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')
    return new RegExp(`^${expression}$`).test(literal)
  })
}

if (problems.length > 0) {
  console.error(`Permission map check failed (${problems.length}):`)
  for (const problem of problems) console.error(`  ${problem}`)
  console.error('\nSee .claude/skills/permission-maps/SKILL.md')
  process.exit(1)
}
console.log(`Permission maps: ${SUPPORTED_PROVIDERS.length} account types, all mapped and labeled.`)
