import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'crypto'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { db } from '@shared/lib/db'
import { agentAcl } from '@shared/lib/db/schema'
import { isAuthMode } from '@shared/lib/auth/mode'
import { captureException } from '@shared/lib/error-reporting'
import { background } from '@shared/lib/background'
import { getTempUploadsDir } from '@shared/lib/utils/file-storage'
import { UploadOutcomeUnknownError } from '@shared/lib/utils/chunked-upload'
import type { ZipSource } from '@shared/lib/utils/zip'
import { deleteAgent } from './agent-service'
import { exportAgentFull, exportAgentTemplate, getAgentTemplatePrompt, hasOnboardingSkill, importAgentFromTemplate } from './agent-template-service'
import { announceAgentCreated } from './collaboration-events'
import { logAuditEvent } from './audit-log-service'

export const agentPackageModeSchema = z.enum(['template', 'full'])
export type AgentPackageMode = z.infer<typeof agentPackageModeSchema>

// Create owner ACL entry when an agent is created in auth mode
async function createOwnerAcl(userId: string, agentSlug: string) {
  if (!isAuthMode()) return
  await db.insert(agentAcl).values({
    id: randomUUID(),
    userId,
    agentSlug,
    role: 'owner',
    createdAt: new Date(),
  })
  // Notification streams load the user's agents when they open; this tells
  // the creator's open streams to load again and follow the new agent.
  announceAgentCreated(agentSlug, [userId])
}

// Insert the owner ACL for a just-created agent, rolling back the on-disk
// workspace if the ACL write fails. Agent creation writes the workspace
// (directory + AGENTS.md) before the ACL row exists; without this, a transient
// ACL insert failure would return 500 but leave an orphaned agent directory
// with no owner ACL (SUP-207). The cleanup is best-effort and guarded so a
// failed rollback never masks the original error. In non-auth mode
// createOwnerAcl is a no-op, so this never rolls back there.
export async function createOwnerAclOrRollback(userId: string, agentSlug: string) {
  try {
    await createOwnerAcl(userId, agentSlug)
  } catch (error) {
    let rolledBack = true
    try {
      await deleteAgent(agentSlug)
    } catch (cleanupError) {
      // Rollback failed: the agent workspace is now orphaned (exists on disk with
      // no owner ACL). This is the worst case and needs operator attention, so
      // report it as a distinct error (the original ACL failure is reported below).
      rolledBack = false
      console.error(`Failed to roll back orphaned agent workspace "${agentSlug}" after owner ACL insert failed:`, cleanupError)
      captureException(cleanupError, {
        tags: { component: 'agents', operation: 'owner-acl-rollback' },
        extra: { agentSlug, userId, originalError: error instanceof Error ? error.message : String(error) },
        level: 'error',
      })
    }
    // Report the ACL insert failure itself. A clean rollback is a recovered
    // failure (warning); a failed rollback left an orphan behind (error).
    captureException(error, {
      tags: { component: 'agents', operation: 'owner-acl-insert' },
      extra: { agentSlug, userId, rolledBack },
      level: rolledBack ? 'warning' : 'error',
    })
    throw error
  }
}

/**
 * Import an agent package for this user: the agent, its owner, the audit entry,
 * and what the UI's hand-off needs. Once the agent exists, a failure is
 * `UploadOutcomeUnknownError`: the agent may be there.
 */
export async function importAgentPackage(userId: string, zip: ZipSource, mode: AgentPackageMode, name?: string) {
  const agent = await importAgentFromTemplate(zip, name, mode)
  await createOwnerAclOrRollback(userId, agent.slug)
  try {
    const [onboarding, templatePrompt] = await Promise.all([
      hasOnboardingSkill(agent.slug),
      getAgentTemplatePrompt(agent.slug),
    ])
    await logAuditEvent({ userId, object: 'agent', objectId: agent.slug, action: 'imported', details: { name: agent.name } })
    return { ...agent, hasOnboarding: onboarding.hasOnboarding, templatePrompt, onboardingFirstPrompt: onboarding.firstPrompt }
  } catch (error) {
    throw new UploadOutcomeUnknownError(error)
  }
}

const DUPLICATE_STALL_MS = 2 * 60_000

/**
 * Duplicate an agent as "<name> (copy)", or "<name> (template copy)" for a template: Export's package, made by Import,
 * so a copy carries exactly what an export carries. It runs to its end even
 * if the requester goes away.
 */
export async function duplicateAgent(userId: string, source: { slug: string; name: string }, mode: AgentPackageMode) {
  // In the uploads folder: after a crash, its hour-old sweep of loose files (removeStaleLegacyEntries) removes it.
  const dir = getTempUploadsDir()
  await fs.promises.mkdir(dir, { recursive: true })
  const file = path.join(dir, `duplicate-${randomUUID()}.zip`)
  // It runs on after its requester leaves, so a stalled export must end itself: it holds the host's one export slot.
  const stall = new AbortController()
  let stallTimer = setTimeout(() => stall.abort(), DUPLICATE_STALL_MS)
  try {
    const zip = mode === 'full' ? await exportAgentFull(source.slug, stall.signal) : await exportAgentTemplate(source.slug, stall.signal)
    await pipeline(zip, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => stall.abort(), DUPLICATE_STALL_MS)
        yield chunk
      }
    }, fs.createWriteStream(file, { mode: 0o600 }), { signal: stall.signal }).catch((error) => {
      throw stall.signal.aborted ? new Error('The export stopped making progress.') : error
    })
    clearTimeout(stallTimer)
    background(logAuditEvent({ userId, object: 'agent', objectId: source.slug, action: 'exported', details: { type: mode } }), { name: 'agent-package-import.audit-export' })
    const copy = await importAgentPackage(userId, { filePath: file }, mode, `${source.name} (${mode === 'template' ? 'template copy' : 'copy'})`)
    // Auth mode announced it with the owner row. Locally, the requester's other windows learn of it here.
    if (!isAuthMode()) announceAgentCreated(copy.slug, [userId])
    return copy
  } finally {
    clearTimeout(stallTimer)
    await fs.promises.rm(file, { force: true }).catch(() => {})
  }
}
