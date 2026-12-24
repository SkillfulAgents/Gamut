/**
 * Run the same offline reference comparisons as CI, with fixture names.
 * Vitest supplies a fresh settings environment so running this script never
 * needs the developer's Gamut database or their own Claude transcripts.
 *
 *   node --import tsx scripts/compare-usage.ts
 *   CCUSAGE_REFERENCE_BIN=/absolute/path/to/ccusage node --import tsx scripts/compare-usage.ts
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const result = spawnSync(process.execPath, [
  resolve('node_modules/vitest/vitest.mjs'), 'run', '--reporter=verbose',
  'src/shared/lib/services/usage-service',
  'src/shared/lib/llm-provider/model-pricing',
], { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
