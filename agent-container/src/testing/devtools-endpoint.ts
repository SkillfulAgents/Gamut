import * as fs from 'fs'
import * as path from 'path'

/**
 * Where a Chromium started with --remote-debugging-port=0 on `userDataDir`
 * listens: its DevTools HTTP origin and its browser WebSocket. Chromium creates
 * DevToolsActivePort and then writes it, so the file can be there and still be
 * empty: this waits for what it holds, not for the file.
 */
export async function devtoolsEndpoint(userDataDir: string, timeoutMs = 10_000): Promise<{ http: string; ws: string }> {
  const portFile = path.join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const content = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8') : null
    const written = /^(\d+)\n(\/devtools\/browser\/[0-9a-f-]{36})/.exec(content ?? '')
    if (written) return { http: `http://127.0.0.1:${written[1]}`, ws: `ws://127.0.0.1:${written[1]}${written[2]}` }
    if (Date.now() > deadline) throw new Error(`Chromium gave no DevTools port in ${timeoutMs} ms: ${portFile} ${content === null ? 'is missing' : `holds ${JSON.stringify(content)}`}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
