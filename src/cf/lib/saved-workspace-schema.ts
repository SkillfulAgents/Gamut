/**
 * What a saved workspace takes as JSON: the entries a container sends (`/scan`, `/changes`), and the
 * file list SavedWorkspace keeps in R2, checked before each write and after each read.
 */
import { z } from 'zod'
import type { WorkspaceFile } from './saved-workspace'

const HASH = /^[0-9a-f]{64}$/
const KINDS: readonly unknown[] = ['file', 'symlink', 'dir']
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export const isHash = (value: unknown): value is string => typeof value === 'string' && HASH.test(value)

export function isList<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(isItem)
}

/** A path inside the workspace: relative, with no empty, `.` or `..` part. */
export function isWorkspacePath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** One entry of a save, as the cf-workspace-server sends it; restore writes each one under /workspace. */
export function isWorkspaceFile(value: unknown): value is WorkspaceFile {
  if (!value || typeof value !== 'object') return false
  const file = value as Record<string, unknown>
  const kind = file.kind ?? 'file'
  if (!isWorkspacePath(file.path) || !KINDS.includes(kind) || !isCount(file.size) || !isCount(file.mode) || file.mode > 0o7777) return false
  if (file.mtimeMs !== undefined && typeof file.mtimeMs !== 'number') return false
  if (kind === 'symlink') return typeof file.target === 'string' && file.target !== '' && !file.target.includes('\0')
  return kind === 'file' ? isHash(file.hash) : file.hash === ''
}

/** The file list as R2 keeps it: the saved entries, and the hashes pending and cold (SavedWorkspace). */
export const fileListSchema = z.object({
  version: z.number().int().nonnegative(),
  files: z.array(z.custom<WorkspaceFile>(isWorkspaceFile, 'an entry no save writes')),
  pending: z.array(z.string().regex(HASH)),
  cold: z.array(z.string().regex(HASH)),
})
