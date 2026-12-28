/**
 * One script's process on this machine: started as the leader of a process
 * group of its own, so stopping it stops everything it started, and read as it
 * runs, so what it printed is there however it ends. On macOS and Linux it
 * never outlives this process, not even one that is killed. On Windows it can
 * outlive one that crashed.
 */
import { execFile, spawn, type ChildProcess } from 'child_process'
import type { Socket } from 'net'

/** How long a script asked to stop has to do so before it is killed. */
export const STOP_GRACE_MS = 2_000
/**
 * How long to keep reading once the script itself has ended. A command it left
 * in the background holds its output open, so the end of the output may never
 * come.
 */
const DRAIN_MS = 250
/** How long a killed script has to be gone, before whoever stopped it is answered without it. */
const KILLED_MS = 1_000
/** What is kept of one output stream: its start and its latest part, in characters. */
const HEAD_LIMIT = 100_000
const TAIL_LIMIT = 900_000

/**
 * Runs its arguments as a command, in the group it leads, beside a guard. The
 * guard is started by a shell of its own that ends at once, so it is not the
 * script's child: a program that waits for all its children would wait for the
 * guard too, and never end. The guard waits on descriptor 3, whose other end this process holds: a line says
 * the script is over, and the end of it, that this process is gone, however it
 * went. Then the guard stops the group, as `stopGroup` does.
 */
const GUARDED = `
( (trap '' TERM; read -r line <&3 || { kill -TERM -$$; sleep ${STOP_GRACE_MS / 1000}; kill -KILL -$$; }) >/dev/null 2>&1 & )
exec "$@" 3<&-`

export interface ScriptOutput {
  stdout: string
  stderr: string
}

/** The exit status, the signal that ended it (SIGKILL), or the spawn error's name (ENOENT) when it could not start. */
export type ScriptExitCode = number | string

export interface ScriptProcess {
  /** Resolves once the script has ended and its output is read. Never rejects. */
  readonly ended: Promise<ScriptExitCode>
  /** What it has printed so far. */
  output(): ScriptOutput
  /** Stops it and everything it started. Resolves once they are gone, or were killed and still are not. */
  stop(): Promise<void>
}

/** A stream's text, capped: what falls between its start and its latest part is dropped, and said so. */
class CappedText {
  private head = ''
  private tail = ''
  private dropped = 0

  push(text: string): void {
    const room = HEAD_LIMIT - this.head.length
    if (room > 0) this.head += text.slice(0, room)
    if (text.length <= room) return
    this.tail += text.slice(Math.max(0, room))
    // Cut back only once it is well over: a cut copies the whole tail.
    if (this.tail.length > TAIL_LIMIT * 2) this.trim()
  }

  private trim(): void {
    const excess = this.tail.length - TAIL_LIMIT
    if (excess <= 0) return
    this.tail = this.tail.slice(excess)
    this.dropped += excess
  }

  toString(): string {
    this.trim()
    if (this.dropped === 0) return this.head + this.tail
    // A cut can split a surrogate pair, and half of one is not valid in a request to the model.
    return `${this.head.toWellFormed()}\n[… ${this.dropped} characters left out …]\n${this.tail.toWellFormed()}`
  }
}

export function startScriptProcess(command: string, args: string[]): ScriptProcess {
  const posix = process.platform !== 'win32'
  const [file, fileArgs]: [string, string[]] = posix ? ['/bin/sh', ['-c', GUARDED, 'sh', command, ...args]] : [command, args]
  const child: ChildProcess = spawn(file, fileArgs, {
    // A group of its own. On Windows this would open a console window instead.
    detached: posix,
    windowsHide: true,
    // Nobody can type into it: a command that reads its input gets the end of it rather than waiting forever.
    stdio: ['ignore', 'pipe', 'pipe', ...(posix ? ['pipe' as const] : [])],
  })
  const guard = child.stdio[3] as Socket | undefined
  guard?.on('error', () => {})
  const dismissGuard = () => { guard?.end('over\n') }
  const stdout = new CappedText()
  const stderr = new CappedText()
  let reading = true
  // The pipes of a spawned process are sockets.
  const pipes = [child.stdout, child.stderr] as Socket[]
  const read = (stream: Socket, text: CappedText) => {
    stream.setEncoding('utf8')
    // Read to its end even when nothing more is kept: a command left in the
    // background would be killed for writing to a closed pipe.
    stream.on('data', (chunk: string) => {
      if (reading) text.push(chunk)
    })
    stream.on('error', () => {})
  }
  read(pipes[0], stdout)
  read(pipes[1], stderr)

  const ended = new Promise<ScriptExitCode>((resolve) => {
    const finish = (exitCode: ScriptExitCode) => {
      reading = false
      // What the script left running must not keep this process from exiting.
      for (const pipe of pipes) pipe.unref()
      resolve(exitCode)
    }
    child.once('error', (error: NodeJS.ErrnoException) => finish(error.code ?? 'ERROR'))
    child.once('exit', (code, signal) => {
      dismissGuard()
      const exitCode = code ?? signal ?? 1
      const drained = setTimeout(() => finish(exitCode), DRAIN_MS)
      child.once('close', () => {
        clearTimeout(drained)
        finish(exitCode)
      })
    })
  })

  return {
    ended,
    output: () => ({ stdout: stdout.toString(), stderr: stderr.toString() }),
    stop: async () => {
      dismissGuard()
      await (posix ? stopGroup(child) : stopWindowsTree(child))
      await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, KILLED_MS))])
    },
  }
}

/** Asks the whole group to stop, then kills what is left of it. */
async function stopGroup(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || !signalGroup(child.pid, 'SIGTERM')) return
  const deadline = Date.now() + STOP_GRACE_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (!signalGroup(child.pid, 0)) return
  }
  signalGroup(child.pid, 'SIGKILL')
}

/** False when nothing is left in the group. */
function signalGroup(leader: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-leader, signal)
    return true
  } catch (error) {
    // Something is there, but it is not ours to signal (it changed user, as sudo does).
    return (error as NodeJS.ErrnoException).code === 'EPERM' && signal !== 0
  }
}

/** Windows has no groups to signal, and a killed parent leaves its children running: taskkill ends the tree. */
function stopWindowsTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve())
  })
}
