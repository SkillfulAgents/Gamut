#!/usr/bin/env node
// Keeps src/shared/lib/services/__fixtures__/usage-data free of real session data.
// Fixtures may hold only usage rows: type, timestamp, role, model, token counters and ids.
// Real Anthropic request/message ids are remapped 1:1 to synthetic ids (dedup keys stay equal),
// subagent descriptions are replaced, and any non-transcript file (tool-result dumps) is removed.
//
//   node scripts/sanitize-usage-fixtures.mjs          rewrite in place (idempotent)
//   node scripts/sanitize-usage-fixtures.mjs --check  exit 1 if anything would change
import { readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../src/shared/lib/services/__fixtures__/usage-data', import.meta.url))
const check = process.argv.includes('--check')

const REAL_ID = /"((?:req|msg)_)(?!synth)([A-Za-z0-9]{24})"/g
const SYNTH_ID = /"(?:req|msg)_synth(\d{19})"/g
const SECRET = /sk-ant-|sk-proj-|xox[abposr]-|gh[pousr]_[A-Za-z0-9]{20}|github_pat_|AKIA[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY|@[A-Za-z0-9-]+\.[A-Za-z]{2,}/
const SUBAGENT_DESCRIPTION = 'Synthetic subagent task'

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
}

const files = walk(ROOT)
let next = 0
for (const f of files.filter((p) => p.endsWith('.jsonl'))) {
  for (const m of readFileSync(f, 'utf8').matchAll(SYNTH_ID)) next = Math.max(next, Number(m[1]))
}

const ids = new Map()
const problems = []
for (const file of files) {
  const rel = relative(ROOT, file)
  if (file.endsWith('.jsonl')) {
    const before = readFileSync(file, 'utf8')
    const after = before.replace(REAL_ID, (_, prefix, id) => {
      const key = prefix + id
      if (!ids.has(key)) ids.set(key, `${prefix}synth${String(++next).padStart(19, '0')}`)
      return `"${ids.get(key)}"`
    })
    if (SECRET.test(after)) problems.push(`${rel}: secret- or email-like value`)
    if (after !== before) {
      problems.push(`${rel}: real request/message ids`)
      if (!check) writeFileSync(file, after)
    }
  } else if (file.endsWith('.meta.json')) {
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    if (meta.description !== undefined && meta.description !== SUBAGENT_DESCRIPTION) {
      problems.push(`${rel}: real subagent description`)
      if (!check) writeFileSync(file, JSON.stringify({ ...meta, description: SUBAGENT_DESCRIPTION }))
    }
  } else if (!file.endsWith('README.md')) {
    problems.push(`${rel}: not a transcript`)
    if (!check) rmSync(file)
  }
}

for (const p of problems) console.log(p)
console.log(`${files.length} files scanned, ${ids.size} ids remapped, ${problems.length} issues`)
if (check && problems.length) process.exit(1)
