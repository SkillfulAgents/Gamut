import * as fs from 'fs/promises'
import * as path from 'path'
import type { ResourceUsage } from './resource-usage-schema'

/** Set on each session's Claude process; every process it starts inherits it. */
export const RESOURCE_TAG_ENV = 'SUPERAGENT_RESOURCE_TAG'

const MAX_PROCESSES = 4096
const MAX_ANCESTRY_DEPTH = 64
const PAGE_SIZE_BYTES = 4096
const BROWSER_PROCESS_NAME = /chrom|headless_shell|agent-browser/i

export interface ProcessMemory {
  pid: number
  ppid: number
  name: string
  tag: string | undefined
  memoryBytes: number
}

export interface ResourceOwners {
  /** Resource tag → the session whose process carries it. */
  sessionTags: Map<string, string>
  /** Root pid → the dashboard it serves. Its child processes count for it too. */
  dashboardRoots: Map<number, string>
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return null
  }
}

function meminfoBytes(meminfo: string, key: string): number | null {
  const kb = meminfo.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'))?.[1]
  return kb === undefined ? null : Number(kb) * 1024
}

/**
 * Memory in use and its limit. Under a cgroup limit, usage is
 * `memory.current` less inactive file cache (what `docker stats` reports).
 * Without one (the container is its own VM), it is MemTotal less MemAvailable.
 */
export async function readMemoryTotals(root = '/'): Promise<{ usedBytes: number; limitBytes: number }> {
  const meminfo = await readText(path.join(root, 'proc/meminfo'))
  const memTotal = meminfo ? meminfoBytes(meminfo, 'MemTotal') : null
  if (!meminfo || memTotal === null) throw new Error('Cannot read /proc/meminfo')

  const cgroup = path.join(root, 'sys/fs/cgroup')
  const max = (await readText(path.join(cgroup, 'memory.max')))?.trim()
  const current = Number((await readText(path.join(cgroup, 'memory.current')))?.trim())
  if (max && /^\d+$/.test(max) && Number.isFinite(current)) {
    const stat = (await readText(path.join(cgroup, 'memory.stat'))) ?? ''
    const inactiveFile = Number(stat.match(/^inactive_file (\d+)$/m)?.[1] ?? 0)
    return { usedBytes: Math.max(0, current - inactiveFile), limitBytes: Math.min(Number(max), memTotal) }
  }

  const available = meminfoBytes(meminfo, 'MemAvailable') ?? memTotal
  return { usedBytes: Math.max(0, memTotal - available), limitBytes: memTotal }
}

async function readProcess(procDir: string, pid: number): Promise<ProcessMemory | null> {
  const dir = path.join(procDir, String(pid))
  const stat = await readText(path.join(dir, 'stat'))
  if (!stat) return null
  // The name sits in parentheses and may hold spaces or ')': fields resume after the last ')'.
  const nameEnd = stat.lastIndexOf(')')
  const name = stat.slice(stat.indexOf('(') + 1, nameEnd)
  const ppid = Number(stat.slice(nameEnd + 2).split(' ')[1])

  const environ = await readText(path.join(dir, 'environ'))
  const tagEntry = environ?.split('\0').find((entry) => entry.startsWith(`${RESOURCE_TAG_ENV}=`))
  const tag = tagEntry?.slice(RESOURCE_TAG_ENV.length + 1)

  const rollup = await readText(path.join(dir, 'smaps_rollup'))
  const pssKb = rollup?.match(/^Pss:\s+(\d+) kB/m)?.[1]
  let memoryBytes = pssKb === undefined ? 0 : Number(pssKb) * 1024
  if (pssKb === undefined) {
    const residentPages = Number((await readText(path.join(dir, 'statm')))?.split(' ')[1])
    memoryBytes = Number.isFinite(residentPages) ? residentPages * PAGE_SIZE_BYTES : 0
  }
  return { pid, ppid, name, tag, memoryBytes }
}

/** Every process the container can see, up to `MAX_PROCESSES`. One that exits mid-read is skipped. */
export async function readProcesses(root = '/'): Promise<ProcessMemory[]> {
  const procDir = path.join(root, 'proc')
  const pids = (await fs.readdir(procDir))
    .filter((entry) => /^\d+$/.test(entry))
    .slice(0, MAX_PROCESSES)
    .map(Number)
  const processes = await Promise.all(pids.map((pid) => readProcess(procDir, pid)))
  return processes.filter((entry): entry is ProcessMemory => entry !== null)
}

function dashboardOf(entry: ProcessMemory, byPid: Map<number, ProcessMemory>, roots: Map<number, string>): string | undefined {
  let current: ProcessMemory | undefined = entry
  for (let depth = 0; current && depth < MAX_ANCESTRY_DEPTH; depth += 1) {
    const slug = roots.get(current.pid)
    if (slug !== undefined) return slug
    current = byPid.get(current.ppid)
  }
  return undefined
}

function addTo(totals: Map<string, number>, key: string, bytes: number): void {
  totals.set(key, (totals.get(key) ?? 0) + bytes)
}

/**
 * Split process memory into rows. A session's tag wins, so a browser or
 * server a session started itself counts for that session. Then a dashboard's
 * process tree, then the shared browser. Anything else is in no row.
 * Rows come largest first.
 */
export function attributeMemory(
  processes: ProcessMemory[],
  owners: ResourceOwners,
): Pick<ResourceUsage, 'sessions' | 'dashboards' | 'browserBytes'> {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]))
  const sessions = new Map<string, number>()
  const dashboards = new Map<string, number>()
  let browserBytes = 0
  for (const entry of processes) {
    const sessionId = entry.tag === undefined ? undefined : owners.sessionTags.get(entry.tag)
    if (sessionId !== undefined) {
      addTo(sessions, sessionId, entry.memoryBytes)
      continue
    }
    const slug = dashboardOf(entry, byPid, owners.dashboardRoots)
    if (slug !== undefined) addTo(dashboards, slug, entry.memoryBytes)
    else if (BROWSER_PROCESS_NAME.test(entry.name)) browserBytes += entry.memoryBytes
  }
  const largestFirst = (a: { memoryBytes: number }, b: { memoryBytes: number }) => b.memoryBytes - a.memoryBytes
  return {
    sessions: [...sessions].map(([sessionId, memoryBytes]) => ({ sessionId, memoryBytes })).sort(largestFirst),
    dashboards: [...dashboards].map(([slug, memoryBytes]) => ({ slug, memoryBytes })).sort(largestFirst),
    browserBytes,
  }
}

export async function readResourceUsage(owners: ResourceOwners, root = '/'): Promise<ResourceUsage> {
  const [totals, processes] = await Promise.all([readMemoryTotals(root), readProcesses(root)])
  return { ...totals, ...attributeMemory(processes, owners) }
}
