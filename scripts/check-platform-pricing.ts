/**
 * Compare the app with a checkout of the Platform proxy. No credentials,
 * database, or model requests required.
 *   node --import tsx scripts/check-platform-pricing.ts ../platform/apps/proxy/src/model-pricing.json
 */
import { readFileSync } from 'node:fs'
import { PLATFORM_CATALOG } from '../src/shared/lib/llm-provider/builtin-catalogs'
import { builtinRateCard } from '../src/shared/lib/llm-provider/model-pricing-lookup'
import { modelPricingTableSchema } from '../src/shared/lib/llm-provider/model-pricing-schema'

function readProxyRates(path: string) {
  try {
    return modelPricingTableSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    throw new Error(`Could not read Platform pricing at ${path}`, { cause: error })
  }
}

const path = process.argv[2]
if (!path) throw new Error('Pass the path to the proxy’s model-pricing.json')
const proxy = readProxyRates(path)
const catalog = new Map(PLATFORM_CATALOG.map((model) => [model.id, model]))
const ids = new Set([...catalog.keys(), ...Object.keys(proxy)])
const differences: string[] = []
let missingHourlyRates = 0

for (const id of ids) {
  const app = builtinRateCard(id)
  const remote = proxy[id]
  if (!remote || !app) {
    differences.push(`${id} missing from ${!remote ? 'proxy' : 'app'}`)
    continue
  }

  const compare = (field: string, local: unknown, expected: unknown) => {
    if (local !== expected) differences.push(`${id} ${field} — app ${local}, proxy ${expected}`)
  }
  for (const field of ['input', 'output', 'cacheCreation', 'cacheRead'] as const) {
    compare(field, app[field], remote[field])
    compare(`longContext.${field}`, app.longContext?.[field], remote.longContext?.[field])
  }
  // A proxy table without hourly prices cannot verify the duration split.
  // Check the app's Claude rule independently and compare any published rate.
  if (id.startsWith('claude-')) {
    compare('cacheCreation1h', app.cacheCreation1h, remote.input * 2)
    if (remote.cacheCreation1h === undefined) missingHourlyRates++
    else compare('proxy cacheCreation1h', app.cacheCreation1h, remote.cacheCreation1h)
    if (remote.longContext) {
      compare('longContext.cacheCreation1h', app.longContext?.cacheCreation1h, remote.longContext.input * 2)
      if (remote.longContext.cacheCreation1h !== undefined) {
        compare('proxy longContext.cacheCreation1h', app.longContext?.cacheCreation1h, remote.longContext.cacheCreation1h)
      }
    }
  }
  compare('threshold', app.longContext?.thresholdTokens, remote.longContext?.thresholdTokens)
  compare('inclusive', !!app.longContext?.thresholdInclusive, !!remote.longContext?.thresholdInclusive)
  // A retired speed may still be priced for old transcripts. Compare every
  // tier on the proxy, including passthrough traffic outside the picker.
  for (const speed of ['slow', 'fast'] as const) {
    if (remote.speedMultipliers?.[speed] !== undefined || catalog.get(id)?.supportedSpeeds?.includes(speed)) {
      compare(speed, app.speedMultipliers?.[speed], remote.speedMultipliers?.[speed])
    }
  }
}

if (differences.length) {
  console.error(differences.join('\n'))
  process.exitCode = 1
} else {
  console.log(`Matched shared rates for ${ids.size} proxy models, including all ${catalog.size} Platform catalog models.`)
  if (missingHourlyRates) {
    console.log(`The proxy table omits one-hour rates for ${missingHourlyRates} Claude models. The app uses 2× input.`)
  }
}
