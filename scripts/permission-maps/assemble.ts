/**
 * Write validated permission specs into the source files.
 *
 *   src/shared/lib/proxy/scope-maps.ts       the provider's entry in SCOPE_MAPS
 *   src/shared/lib/proxy/scope-metadata.ts   its keys' descriptions and labels
 *   src/shared/lib/proxy/scope-map-probes.ts its probes, run by scope-map-probes.test.ts
 *
 * Each provider is replaced in place when present and added otherwise, so the
 * run is idempotent. A spec with a validation error is refused, and nothing is
 * written unless every named spec passes.
 *
 * Usage:
 *   npx tsx scripts/permission-maps/assemble.ts            every spec in scripts/.permission-specs/
 *   npx tsx scripts/permission-maps/assemble.ts jira dub   just these
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { resolve, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import { SUPPORTED_PROVIDERS } from '../../src/shared/lib/account-providers/service-catalog'
import { SPECS_DIR, loadSpec, specPath, validateSpec } from './validate-spec'
import type { PermissionSpec } from './spec-schema'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROXY_DIR = resolve(__dirname, '../../src/shared/lib/proxy')
const MAPS_FILE = resolve(PROXY_DIR, 'scope-maps.ts')
const META_FILE = resolve(PROXY_DIR, 'scope-metadata.ts')
const PROBES_FILE = resolve(PROXY_DIR, 'scope-map-probes.ts')

const q = (s: string) => JSON.stringify(s)
const list = (xs: string[]) => `[${xs.map(q).join(', ')}]`

function mapEntry(spec: PermissionSpec): string {
  const sources = [...new Set([...spec.sources.scopes, ...spec.sources.api])]
  const lines = [
    `  // Sources: ${sources.join(' ')}`,
    `  ${q(spec.provider)}: {`,
    `    provider: ${q(spec.provider)},`,
    `    apiHost: ${q(spec.apiHost)},`,
    ...(spec.scopeFallbacks?.length ? [`    scopeFallbacks: ${list(spec.scopeFallbacks)},`] : []),
    `    basePath: ${q(spec.basePath)},`,
    `    allScopes: ${list(spec.scopes.map((s) => s.key))},`,
    `    scopeMap: [`,
    ...spec.endpoints.map((e) =>
      `      { method: ${q(e.method)}, pathPattern: ${q(e.pathPattern)}, sufficientScopes: ${list(e.sufficientScopes)}, description: ${q(e.description)} },`),
    `    ],`,
    `  },`,
  ]
  return lines.join('\n') + '\n'
}

function metaEntry(spec: PermissionSpec): string {
  const scopes = [...spec.scopes].sort((a, b) => a.key.localeCompare(b.key))
  return [
    `  ${q(spec.provider)}: {`,
    ...scopes.map((s) => `    ${q(s.key)}: { description: ${q(s.description)}, label: ${q(s.label)} },`),
    `  },`,
  ].join('\n') + '\n'
}

function probesEntry(spec: PermissionSpec): string {
  return [
    `  ${q(spec.provider)}: [`,
    ...spec.probes.map((p) => {
      const fields = [
        `method: ${q(p.method)}`,
        `path: ${q(p.path)}`,
        ...(p.host ? [`host: ${q(p.host)}`] : []),
        ...(p.body !== undefined ? [`body: ${q(p.body)}`] : []),
        `expectScopes: ${list(p.expectScopes)}`,
        ...(p.expectAmbiguous !== undefined ? [`expectAmbiguous: ${p.expectAmbiguous}`] : []),
        ...(p.note ? [`note: ${q(p.note)}`] : []),
      ]
      return `    { ${fields.join(', ')} },`
    }),
    `  ],`,
  ].join('\n') + '\n'
}

/**
 * The [start, end) line range of the object literal assigned to `exportName`,
 * between its opening line and its closing `}` / `};` line at column 0.
 */
function literalBounds(lines: string[], exportName: string): { open: number; close: number } {
  const open = lines.findIndex((l) => l.startsWith(`export const ${exportName}`))
  if (open === -1) throw new Error(`cannot find export const ${exportName}`)
  const close = lines.findIndex((l, i) => i > open && /^\};?$/.test(l))
  if (close === -1) throw new Error(`cannot find the end of ${exportName}`)
  return { open, close }
}

/** Line range of a top-level `"key": {` / `"key": [` block inside the literal, with a `// Sources:` line above it. */
function blockBounds(lines: string[], open: number, close: number, key: string): { start: number; end: number } | null {
  const head = lines.findIndex((l, i) => i > open && i < close && (l.startsWith(`  ${q(key)}: {`) || l.startsWith(`  ${q(key)}: [`)))
  if (head === -1) return null
  const end = lines.findIndex((l, i) => i > head && /^ {2}[\]}],$/.test(l))
  if (end === -1) throw new Error(`cannot find the end of the "${key}" block`)
  const start = lines[head - 1]?.startsWith('  // Sources:') ? head - 1 : head
  return { start, end: end + 1 }
}

/** Top-level keys of the literal, in file order. */
function topLevelKeys(lines: string[], open: number, close: number): Array<{ key: string; line: number }> {
  const keys: Array<{ key: string; line: number }> = []
  for (let i = open + 1; i < close; i++) {
    const m = /^ {2}"([^"]+)": [{[]$/.exec(lines[i])
    if (m) keys.push({ key: m[1], line: i })
  }
  return keys
}

type Placement = 'append' | 'alphabetical'

function upsert(file: string, exportName: string, key: string, text: string, placement: Placement): string {
  const lines = file.split('\n')
  const { open, close } = literalBounds(lines, exportName)
  const existing = blockBounds(lines, open, close, key)
  const block = text.replace(/\n$/, '').split('\n')
  if (existing) {
    lines.splice(existing.start, existing.end - existing.start, ...block)
    return lines.join('\n')
  }
  let at = close
  if (placement === 'alphabetical') {
    const next = topLevelKeys(lines, open, close).find((k) => k.key.localeCompare(key) > 0)
    if (next) at = lines[next.line - 1]?.startsWith('  // Sources:') ? next.line - 1 : next.line
  }
  lines.splice(at, 0, ...block)
  return lines.join('\n')
}

const PROBES_HEADER = `/**
 * Requests each assembled permission map must classify, and the keys it must
 * return for them. Written by scripts/permission-maps/assemble.ts from the
 * staged specs; scope-map-probes.test.ts runs them through the real matcher.
 * Edit a provider's probes in its spec and re-assemble, or edit here by hand
 * when the map is edited by hand.
 */

export interface ScopeMapProbe {
  method: string
  path: string
  host?: string
  body?: string
  /** Empty: the request must match nothing and fall to the account default. */
  expectScopes: string[]
  expectAmbiguous?: boolean
  note?: string
}

export const SCOPE_MAP_PROBES: Record<string, ScopeMapProbe[]> = {
}
`

function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const slugs = args.length > 0
    ? args
    : readdirSync(SPECS_DIR).filter((f) => f.endsWith('.json')).map((f) => basename(f, '.json'))
  if (slugs.length === 0) {
    console.error(`No specs in ${SPECS_DIR}`)
    process.exit(2)
  }

  const specs: PermissionSpec[] = []
  let failed = false
  for (const slug of slugs) {
    const path = specPath(slug)
    if (!existsSync(path)) {
      console.error(`${slug}: no spec at ${path}`)
      failed = true
      continue
    }
    const spec = loadSpec(path)
    const report = validateSpec(spec, basename(path, '.json'))
    if (report.errors.length > 0) {
      console.error(`${slug}: ${report.errors.length} validation errors — run validate-spec.ts ${slug}`)
      failed = true
      continue
    }
    specs.push(spec)
  }
  if (failed) {
    console.error('\nNothing written.')
    process.exit(1)
  }

  // Catalog order, so the maps file reads like the Connections directory.
  const order = new Map(SUPPORTED_PROVIDERS.map((p, i) => [p.slug, i]))
  specs.sort((a, b) => (order.get(a.provider) ?? 1e9) - (order.get(b.provider) ?? 1e9))

  let maps = readFileSync(MAPS_FILE, 'utf8')
  let meta = readFileSync(META_FILE, 'utf8')
  let probes = existsSync(PROBES_FILE) ? readFileSync(PROBES_FILE, 'utf8') : PROBES_HEADER
  for (const spec of specs) {
    maps = upsert(maps, 'SCOPE_MAPS', spec.provider, mapEntry(spec), 'append')
    meta = upsert(meta, 'SCOPE_METADATA', spec.provider, metaEntry(spec), 'alphabetical')
    probes = upsert(probes, 'SCOPE_MAP_PROBES', spec.provider, probesEntry(spec), 'alphabetical')
  }
  writeFileSync(MAPS_FILE, maps)
  writeFileSync(META_FILE, meta)
  writeFileSync(PROBES_FILE, probes)
  console.log(`Assembled ${specs.length} provider(s): ${specs.map((s) => s.provider).join(', ')}`)
  console.log('Next: npx vitest run src/shared/lib/proxy/ src/shared/lib/tools/bash/service-call.test.ts')
}

main()
