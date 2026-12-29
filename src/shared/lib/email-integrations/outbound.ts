import { createHash } from 'node:crypto'
import { z } from 'zod'
import { agents, readWorkspaceFile } from '../agent-actor'
import { WorkspaceFileError } from '../agent-actor/workspace-path'
import type { AgentIntegrationRecord, IntegrationTool } from '../agent-integrations/types'
import { parseEmailConfig, emailMessageSchema, emailSendSchema } from './config-schema'
import { clientFor, EmailGatewayError } from './gateway-client'
import { FONT } from './request-email'
import { markdownToHtml, markdownToPlainText } from '../markdown-render'

import { sanitizeUploadFilename } from '../utils/path-safety'
import { UploadTooLargeError } from '../utils/chunked-upload'

/** A send the app refuses because of what the agent passed. The message is shown to the agent. */
class EmailSendInputError extends Error {
  constructor(message: string) { super(message); this.name = 'EmailSendInputError' }
}
/** What to tell the agent about a failed send, or null when the error is not one it can act on. */
export function describeSendFailure(error: unknown): { message: string; status: 400 | 503 } | null {
  if (error instanceof EmailSendInputError) return { message: `Not sent: ${error.message}`, status: 400 }
  if (!(error instanceof EmailGatewayError)) return null
  // The gateway may have queued the email before it failed or timed out.
  if (error.status >= 500) return {
    message: `${error.message.replace(/\.$/, '')}. It is unknown whether the email was sent. Retry with the same idempotency_key and identical content, so it cannot be sent twice.`,
    status: 503,
  }
  // Matched by text: the gateway also answers 429 for a limit that clears after a minute.
  const dailyLimit = error.status === 429 && error.message === 'Rolling 24-hour recipient delivery limit reached'
  return {
    message: `Not sent: ${error.message}${dailyLimit ? '. Retrying now will not work: each recipient counts against the limit for 24 hours after the send that used it.' : ''}`,
    status: 400,
  }
}
export const emailToolSchema = z.object({
  to: z.array(z.string().email()).optional(), cc: z.array(z.string().email()).default([]), bcc: z.array(z.string().email()).default([]),
  subject: z.string().optional(), reply_to_message_id: z.string().uuid().optional(), reply_all: z.boolean().default(false),
  attachment_paths: z.array(z.string()).max(10).default([]), idempotency_key: z.string().min(1).max(128).regex(/^[a-zA-Z0-9._:-]+$/, 'Use letters, numbers, dots, underscores, colons or hyphens'),
}).strict().refine(value => !!value.reply_to_message_id || (!!value.to?.length && !!value.subject), 'New emails require recipients and a subject')
const intents = new Map<string, { hash: string; input: z.infer<typeof emailSendSchema> }>()
const pending = new Map<string, Promise<unknown>>()
/** Bounded process-local upload reuse. The gateway owns send idempotency. */
export async function sendToolEmail(record: AgentIntegrationRecord, input: z.infer<typeof emailToolSchema>, text: string, tool: IntegrationTool) {
  const key = `send:${createHash('sha256').update(input.idempotency_key).digest('hex')}`
  const lock = `${record.id}:${key}`
  const previous = pending.get(lock) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(async () => {
    const hash = createHash('sha256').update(JSON.stringify({ input, text })).digest('hex')
    const saved = intents.get(lock)
    if (saved && saved.hash !== hash) throw new EmailSendInputError('Email idempotency key already used with different content')
    let send = saved?.input
    if (!send) {
      const config = parseEmailConfig(record.config)
      const client = clientFor(record)
      const attachmentIds: string[] = []
      let size = 0
      for (const path of input.attachment_paths) {
        const data = await readWorkspaceFile((await agents.require(record.agentSlug)).files, path, 5 * 1024 * 1024).catch((error: unknown) => {
          if (error instanceof UploadTooLargeError || error instanceof WorkspaceFileError) throw new EmailSendInputError(`Attachment ${path}: ${error.message}`)
          throw error
        })
        if (data === null) throw new EmailSendInputError(`Attachment is missing: ${path}`)
        size += data.byteLength
        if (size > 10 * 1024 * 1024) throw new EmailSendInputError('Total attachments exceed 10 MiB')
        const response = await client.request(`/mailboxes/${config.mailboxId}/attachments`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': sanitizeUploadFilename(path).replace(/[^\x20-\x7e]/g, '_') }, body: new Uint8Array(data) })
        attachmentIds.push(z.object({ id: z.string().uuid() }).parse(await response.json()).id)
      }
      const plain = markdownToPlainText(text).text
      const html = `<div style="${FONT};font-size:14px;line-height:1.5;color:#1f2328">\n${markdownToHtml(text)}</div>`
      send = emailSendSchema.parse({
        to: input.to, cc: input.cc, bcc: input.bcc, subject: input.subject,
        text: plain.trim() && plain.length <= emailSendSchema.shape.text.maxLength! ? plain : text,
        html: html.length <= emailSendSchema.shape.html.unwrap().maxLength! ? html : undefined,
        replyToMessageId: input.reply_to_message_id, replyAll: input.reply_all, attachmentIds, idempotencyKey: input.idempotency_key })
      if (intents.size >= 100) intents.delete(intents.keys().next().value!)
      intents.set(lock, { hash, input: send })
    }
    return emailMessageSchema.parse(await tool.execute(send))
  })
  pending.set(lock, run)
  try { return await run } finally { if (pending.get(lock) === run) pending.delete(lock) }
}
