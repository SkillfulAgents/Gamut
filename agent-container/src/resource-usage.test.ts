import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { RESOURCE_TAG_ENV, readMemoryTotals, readResourceUsage } from './resource-usage'

const MIB = 1024 * 1024

let root: string

function write(relative: string, content: string): void {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function addProcess(pid: number, ppid: number, name: string, pssMiB: number, tag?: string): void {
  write(`proc/${pid}/stat`, `${pid} (${name}) S ${ppid} ${pid} ${pid} 0 -1`)
  write(`proc/${pid}/environ`, ['PATH=/usr/bin', ...(tag ? [`${RESOURCE_TAG_ENV}=${tag}`] : [])].join('\0') + '\0')
  write(`proc/${pid}/smaps_rollup`, `00400000-7ffd0000 ---p 00000000 00:00 0 [rollup]\nRss: ${pssMiB * 2048} kB\nPss: ${pssMiB * 1024} kB\n`)
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-usage-'))
  write('proc/meminfo', `MemTotal: ${8192 * 1024} kB\nMemFree: 1024 kB\nMemAvailable: ${6144 * 1024} kB\n`)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('readMemoryTotals', () => {
  it('reads a cgroup limit and leaves inactive file cache out of usage', async () => {
    write('sys/fs/cgroup/memory.max', `${4096 * MIB}\n`)
    write('sys/fs/cgroup/memory.current', `${1500 * MIB}\n`)
    write('sys/fs/cgroup/memory.stat', `anon ${1000 * MIB}\ninactive_file ${300 * MIB}\nactive_file ${200 * MIB}\n`)

    expect(await readMemoryTotals(root)).toEqual({ usedBytes: 1200 * MIB, limitBytes: 4096 * MIB })
  })

  it('caps a cgroup limit at the memory the machine has', async () => {
    write('sys/fs/cgroup/memory.max', `${16384 * MIB}\n`)
    write('sys/fs/cgroup/memory.current', `${1000 * MIB}\n`)

    expect(await readMemoryTotals(root)).toEqual({ usedBytes: 1000 * MIB, limitBytes: 8192 * MIB })
  })

  it('reads the machine itself when the cgroup has no limit', async () => {
    write('sys/fs/cgroup/memory.max', 'max\n')
    write('sys/fs/cgroup/memory.current', `${1000 * MIB}\n`)

    expect(await readMemoryTotals(root)).toEqual({ usedBytes: 2048 * MIB, limitBytes: 8192 * MIB })
  })
})

describe('readResourceUsage', () => {
  it('counts each process for its session, its dashboard or the browser', async () => {
    addProcess(1, 0, 'node', 90)
    // Session A: its CLI, a background Bash and a browser it started itself.
    addProcess(10, 1, 'claude', 300, 'tag-a')
    addProcess(11, 10, 'bash', 20, 'tag-a')
    addProcess(12, 11, 'chrome', 150, 'tag-a')
    // Session B, and a pre-started process no session has claimed yet.
    addProcess(20, 1, 'claude', 250, 'tag-b')
    addProcess(30, 1, 'claude', 200, 'tag-unclaimed')
    // A dashboard server and the child it runs.
    addProcess(40, 1, 'bun', 60)
    addProcess(41, 40, 'next-server (v1', 80)
    // The shared browser the container opened.
    addProcess(50, 1, 'agent-browser', 10)
    addProcess(51, 50, 'chrome', 400)

    const usage = await readResourceUsage({
      sessionTags: new Map([['tag-a', 'session-a'], ['tag-b', 'session-b']]),
      dashboardRoots: new Map([[40, 'sales']]),
    }, root)

    expect(usage.sessions).toEqual([
      { sessionId: 'session-a', memoryBytes: 470 * MIB },
      { sessionId: 'session-b', memoryBytes: 250 * MIB },
    ])
    expect(usage.dashboards).toEqual([{ slug: 'sales', memoryBytes: 140 * MIB }])
    expect(usage.browserBytes).toBe(410 * MIB)
    expect(usage.limitBytes).toBe(8192 * MIB)
  })

  it('falls back to resident pages when a process has no smaps_rollup', async () => {
    addProcess(10, 1, 'claude', 0, 'tag-a')
    fs.rmSync(path.join(root, 'proc/10/smaps_rollup'))
    write('proc/10/statm', '50000 25600 1000 10 0 20000 0')

    const usage = await readResourceUsage({ sessionTags: new Map([['tag-a', 'session-a']]), dashboardRoots: new Map() }, root)

    expect(usage.sessions).toEqual([{ sessionId: 'session-a', memoryBytes: 100 * MIB }])
  })
})
