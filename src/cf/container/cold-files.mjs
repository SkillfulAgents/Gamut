import fs from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

// Dockerfile makes these folders, and cf-workspace-start.sh names them in its mount.
const DIR = '/var/lib/gamut/cold'
// The pipe the root helper reads its one word from.
const MOUNT_PIPE = `${DIR}/mount`
const MOUNT_MS = 20_000

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits until something is mounted on `folder`, whose device was `before`. */
async function untilMounted(folder, before, what) {
  for (const deadline = Date.now() + MOUNT_MS; (await fs.promises.stat(folder)).dev === before; ) {
    if (Date.now() > deadline) throw new Error(`the mount of ${what} timed out`)
    await wait(50)
  }
}

/** Opens the helper's pipe to write to it: null while the helper has not opened its end, as a plain open would wait for it for ever. */
function openMountPipe() {
  try {
    return fs.openSync(MOUNT_PIPE, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)
  } catch (error) {
    if (error?.code === 'ENXIO') return null
    throw error
  }
}

/** Has the root helper lay the local disk over the cold files, at `workspace`. */
async function mountWorkspace(workspace) {
  const before = (await fs.promises.stat(workspace)).dev
  let pipe = openMountPipe()
  for (const deadline = Date.now() + MOUNT_MS; pipe === null; pipe = openMountPipe()) {
    if (Date.now() > deadline) throw new Error('the mount helper does not listen')
    await wait(50)
  }
  try {
    fs.writeSync(pipe, 'mount\n')
  } finally {
    fs.closeSync(pipe)
  }
  await untilMounted(workspace, before, 'the workspace')
}

/**
 * Ends the root helper without a mount, and removes its pipe, so that nothing started later (the
 * agent) can have /workspace mounted: an overlay laid over a workspace in use would hide every
 * file from the next save. For the cf-workspace-server to call before it launches the agent.
 */
export function endMounting() {
  try {
    const pipe = openMountPipe()
    if (pipe !== null) fs.closeSync(pipe)
    // A helper that had not opened the pipe yet finds none, and ends too.
    fs.rmSync(MOUNT_PIPE, { force: true })
  } catch (error) {
    // No pipe: the helper made its mount, or this is not the container.
    if (error?.code !== 'ENOENT') throw error
  }
}

export async function mountWorkspaceFiles({ workspace, store }) {
  const lower = `${DIR}/files`
  const unmounted = (await fs.promises.stat(lower)).dev
  const driver = fileURLToPath(new URL('./workspace-fuse.py', import.meta.url))
  // The files the mount has read, and the ones of the last pack (workspace-fuse.py).
  const kept = `${DIR}/kept`
  const fuse = spawn('/usr/bin/python3.10', ['-I', driver, store, lower, kept], { stdio: ['ignore', 'inherit', 'inherit'] })
  const exited = new Promise((_, reject) => {
    fuse.once('error', reject)
    fuse.once('exit', (code) => reject(new Error(`Workspace FUSE exited with code ${code}`)))
  })
  await Promise.race([untilMounted(lower, unmounted, 'the saved workspace'), exited])
  await mountWorkspace(workspace)
  const upper = `${DIR}/local`
  const delta = async () => {
    try {
      const script = fileURLToPath(new URL('./workspace-delta.py', import.meta.url))
      const { stdout } = await promisify(execFile)('/usr/bin/python3.10', ['-I', script, upper, lower, workspace], {
        timeout: 30_000, maxBuffer: 64 * 1024 ** 2,
      })
      return stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    } catch (cause) {
      throw new Error('Failed to read mounted workspace changes', { cause })
    }
  }
  return { lower, upper, kept, delta }
}
