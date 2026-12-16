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

async function uploadIdentity(body: string, attachments: readonly Attachment[]) {
  const files = []
  for (const entry of attachments) {
    if (entry.type === 'file') files.push(['file', await fileIdentity(entry.file)])
    if (entry.type === 'folder') {
      const children = []
      for (const { file, relativePath } of entry.files) children.push([relativePath, await fileIdentity(file)])
      files.push(['folder', entry.folderName, children])
    }
  }
  return JSON.stringify([body, files])
}

// Retrying the same content, even from a remounted drawer, must not run an
// agent twice. Store only an ID and digest. An edited reply is a distinct send.
export async function threadRequest(
  draftKey: string,
  text: string,
  opening?: Readonly<Parameters<typeof newThreadKey>>,
  upload?: { body: string; attachments: readonly Attachment[] },
) {
  const identity = upload ? await uploadIdentity(upload.body, upload.attachments) : text
  const key = 'thread-request:' + draftKey + ':' + await digest(new TextEncoder().encode(JSON.stringify([!!upload, identity])).buffer)
  const previous = z.uuid().safeParse(localStorage.getItem(key)).data
  const requestId = previous ?? crypto.randomUUID()
  localStorage.setItem(key, requestId)
  if (opening) {
    const discussionKey = newThreadKey(...opening)
    const discussion = sessionStorage.getItem(discussionKey)
    if (discussion) localStorage.setItem(discussionKey, discussion)
  }
  return {
    requestId,
    recoverUpload: upload && previous ? true as const : undefined,
    accepted() {
      if (localStorage.getItem(key) === requestId) localStorage.removeItem(key)
    },
  }
}
