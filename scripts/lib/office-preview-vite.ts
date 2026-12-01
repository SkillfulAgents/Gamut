import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

/** Ship the notices with the bundled engine. The web app also skips its assets during PWA installation. */
export function officePreviewAssets(precacheExclusions?: Set<string>): Plugin {
  return {
    name: 'office-preview-assets',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        this.emitFile({
          type: 'asset',
          fileName: `licenses/silurus-ooxml/${name}`,
          source: readFileSync(new URL(`../../node_modules/@silurus/ooxml/${name}`, import.meta.url)),
        })
      }
      if (!precacheExclusions) return
      precacheExclusions.clear()
      for (const [name, entry] of Object.entries(bundle)) {
        const sources = entry.type === 'chunk' ? entry.moduleIds : entry.originalFileNames
        if (sources.length && sources.every(id => id.includes('/@silurus/ooxml/'))) precacheExclusions.add(name)
      }
    },
  }
}
