import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

const run = promisify(execFile)
// CI uses the newest release outside the repository's npm cooldown.
// The audit script can also verify an already installed newer native CLI.
const binary = process.env.CCUSAGE_REFERENCE_BIN
if (binary && !isAbsolute(binary)) throw new Error('CCUSAGE_REFERENCE_BIN must be an absolute path')
const executable = binary || process.execPath
const prefix = binary ? [] : [createRequire(import.meta.url).resolve('ccusage/src/cli.js')]
const version = execFileSync(executable, [...prefix, '--version'], {
  encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot }, timeout: 15_000,
}).trim()
export const referenceVersion = z.enum(['ccusage 20.1.3', 'ccusage 20.1.4']).parse(version)
export const isCcusage2013 = referenceVersion === 'ccusage 20.1.3'

const usageCounts = z.object({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheCreationTokens: z.int().nonnegative(),
  cacheReadTokens: z.int().nonnegative(),
})

export const referenceDaysSchema = z.array(usageCounts.extend({
  date: z.iso.date(),
  totalCost: z.number().nonnegative(),
  modelBreakdowns: z.array(usageCounts.extend({
    modelName: z.string(),
    cost: z.number().nonnegative(),
  })).default([]),
}))

/** Only use the pinned CLI on test fixtures. Isolate both config and prices
 * from a developer's own history, settings, overrides, secrets and network. */
export async function loadWithCcusage(claudePath: string, since?: string) {
  const args = [...prefix, 'claude', 'daily', '--json', '--mode', 'calculate', '--breakdown', '--offline',
    '--timezone', Intl.DateTimeFormat().resolvedOptions().timeZone]
  if (since) args.push('--since', since)
  const { stdout } = await run(executable, args, {
    cwd: claudePath,
    env: {
      CLAUDE_CONFIG_DIR: claudePath,
      HOME: claudePath,
      USERPROFILE: claudePath,
      SystemRoot: process.env.SystemRoot,
    },
    timeout: 15_000,
  })
  try {
    return z.object({ daily: referenceDaysSchema }).parse(JSON.parse(stdout)).daily
  } catch (error) {
    throw new Error('Unexpected CCUsage daily report for ' + claudePath, { cause: error })
  }
}

/** Run one synthetic transcript in isolation, including deliberately
 * malformed strings. A real user's config directory is never consulted. */
export async function referenceRows(rows: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), 'ccusage-reference-'))
  try {
    const project = join(root, 'projects', 'synthetic')
    await mkdir(project, { recursive: true })
    const lines = rows.map(row => typeof row === 'string' ? row : JSON.stringify(row))
    await writeFile(join(project, 'a.jsonl'), lines.join('\n') + '\n')
    return await loadWithCcusage(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export async function referenceTotals(rows: unknown[]) {
  const days = await referenceRows(rows)
  return {
    tokens: days.reduce((sum, d) => sum + d.inputTokens + d.outputTokens + d.cacheCreationTokens + d.cacheReadTokens, 0),
    cost: days.reduce((sum, d) => sum + d.totalCost, 0),
  }
}
