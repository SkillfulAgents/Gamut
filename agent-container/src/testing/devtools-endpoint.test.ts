import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { devtoolsEndpoint } from './devtools-endpoint'

describe('devtoolsEndpoint', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtools-endpoint-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('waits for the port when the file is there but still empty', async () => {
    const portFile = path.join(dir, 'DevToolsActivePort')
    fs.writeFileSync(portFile, '')
    setTimeout(() => fs.writeFileSync(portFile, '41567\n/devtools/browser/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'), 120)

    expect(await devtoolsEndpoint(dir)).toEqual({
      http: 'http://127.0.0.1:41567',
      ws: 'ws://127.0.0.1:41567/devtools/browser/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0',
    })
  })

  it('says what the file held when no port came', async () => {
    await expect(devtoolsEndpoint(dir, 100)).rejects.toThrow('DevToolsActivePort is missing')
    fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '')
    await expect(devtoolsEndpoint(dir, 100)).rejects.toThrow('DevToolsActivePort holds ""')
  })
})
