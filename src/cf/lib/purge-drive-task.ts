/**
 * Removes what a deleted GitHub drive kept in its object (the repository's copy and unpushed edits),
 * when the deletion itself could not reach the object: the drive's row is gone by then.
 */
import { z } from 'zod'
import { Task, type RetryPolicy, type TaskResult } from '@shared/lib/background-work/task'

const payloadSchema = z.object({ drive: z.string().min(1) }).strict()
type Payload = z.infer<typeof payloadSchema>

export const PURGE_DRIVE_TASK = 'cloudflare.purge-drive'

export class PurgeDriveTask extends Task<Payload> {
  readonly type = PURGE_DRIVE_TASK
  readonly payloadSchema = payloadSchema
  readonly retryPolicy: RetryPolicy = { delaysMs: [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000], maxAttempts: 10 }

  constructor(private readonly purge: (drive: string) => Promise<void>) {
    super()
  }

  async execute({ drive }: Payload): Promise<TaskResult<Payload>> {
    await this.purge(drive)
    return { kind: 'done' }
  }
}
