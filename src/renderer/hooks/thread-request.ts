import { CHIP_MARKER, formatChipMarker } from '@renderer/lib/chip-marker'
import type { Attachment } from '@renderer/components/messages/attachment-preview'
import { z } from 'zod'

// A draft opens locally. Keep its identity across navigation and lost POST
// responses, but starting another sibling after acceptance gets a fresh ID.
function newThreadKey(viewer: string, sessionId: string, agentSlug: string, anchor: string) {
  return 'new-thread:' + JSON.stringify([viewer, sessionId, agentSlug, anchor])
}

export function newDiscussionId(
  viewer: string,
  sessionId: string,
  agentSlug: string,
  anchor: string,
  known: readonly string[] = [],
) {
  const key = newThreadKey(viewer, sessionId, agentSlug, anchor)
  // An unsent draft belongs to this tab. Only a send with an unknown
  // outcome needs recovery after the tab closes. If the server already lists
  // that discussion, New thread must still start an independent sibling.
  const previous = z.uuid().safeParse(sessionStorage.getItem(key) ?? localStorage.getItem(key)).data
  const id = previous && !known.includes(previous) ? previous : crypto.randomUUID()
  sessionStorage.setItem(key, id)
  return id
}

export function forgetDiscussion(viewer: string, sessionId: string, agentSlug: string, anchor: string, id: string) {
  const key = newThreadKey(viewer, sessionId, agentSlug, anchor)
  if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key)
  if (localStorage.getItem(key) === id) localStorage.removeItem(key)
}

async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}

// Upload paths contain timestamps. Hash the local content in bounded chunks
// so closing the tab and reattaching a large file keeps the same request ID.
async function fileIdentity(file: File) {
  const chunks = []
  const size = 4 * 1024 * 1024
  for (let offset = 0; offset < file.size; offset += size) {
    chunks.push(await digest(await file.slice(offset, offset + size).arrayBuffer()))
  }
  return [file.name, chunks]
}

async function uploadIdentity(attachments: readonly Attachment[]) {
  const files = []
  for (const entry of attachments) {
    if (entry.type === 'file') files.push(['file', await fileIdentity(entry.file)])
    if (entry.type === 'folder') {
      const children = []
      for (const { file, relativePath } of entry.files) children.push([relativePath, await fileIdentity(file)])
      files.push(['folder', entry.folderName, children])
    }
  }
  return files
}

// The display name may change while an acknowledgment is outstanding.
// Match the recipient by slug before resolving labels and upload paths.
export function threadRequestBody(draft: string, agentSlug: string) {
  const recipient = formatChipMarker({ kind: 'agent', referent: agentSlug, label: agentSlug })
  const body = draft.replace(CHIP_MARKER, (marker, kind, referent) =>
    kind === 'agent' && referent === agentSlug ? recipient : marker,
  )
  return body === recipient ? null : body
}

// Retrying the same content, even from a remounted drawer, must not run an
// agent twice. Store only an ID and digest. An edited reply is a distinct send.
export async function threadRequest(
  draftKey: string,
  text: string | null,
  opening?: Readonly<Parameters<typeof newThreadKey>>,
  upload?: {
    attachments: readonly Attachment[]
    recoverInvitation?: boolean
  },
) {
  const files = upload && await uploadIdentity(upload.attachments)
  const lookup = async (body: string | null) => {
    const identity = files ? JSON.stringify([body, files]) : body
    const hash = await digest(new TextEncoder().encode(JSON.stringify([!!files, identity])).buffer)
    const key = 'thread-request:' + draftKey + ':' + hash
    return { key, previous: z.uuid().safeParse(localStorage.getItem(key)).data }
  }
  let pending = await lookup(text)
  // After a tab closes, the original invitation may have reached the server.
  // A saved thread no longer prefills that mention. Recover only a matching
  // unresolved upload, never a new file or deliberately edited recipient.
  if (!pending.previous && upload?.recoverInvitation && text === '') {
    const invitation = await lookup(null)
    if (invitation.previous) pending = invitation
  }
  const { key, previous } = pending
  const requestId = previous ?? crypto.randomUUID()
  localStorage.setItem(key, requestId)
  if (opening) {
    const discussionKey = newThreadKey(...opening)
    const discussion = sessionStorage.getItem(discussionKey)
    if (discussion) localStorage.setItem(discussionKey, discussion)
  }
  return {
    requestId,
    recoverRequest: previous ? true as const : undefined,
    accepted() {
      if (localStorage.getItem(key) === requestId) localStorage.removeItem(key)
    },
  }
}
