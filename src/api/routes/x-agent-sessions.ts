import { readSharedSideChat, referenceCursor } from '@shared/lib/services/side-chat-reference'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import { Hono } from 'hono'
import { z } from 'zod'
import { agents } from '@shared/lib/agent-actor'
import { requireAgentCaller } from '../middleware/agent-caller'
import { deleteSessionAndRecords } from '@shared/lib/services/session-deletion'

/**
 * The agent's own way to its sessions' names: the session-history scripts in
 * its container (`/opt/gamut/bin`) call these routes with the agent's proxy
 * token. What the app keeps about a session is in the agent's session index,
 * which the container cannot read, so this is how an agent sees the names
 * people gave its past sessions, renames one, or deletes one.
 *
 * Every route acts on the caller's own sessions only: the agent is whoever
 * the token says, and nothing in the request can name another.
 */
type Variables = { callerSlug: string }
const xAgentSessions = new Hono<{ Variables: Variables }>()

xAgentSessions.use('*', requireAgentCaller)

xAgentSessions.get('/:sessionId/side-chat-references/:messageUuid', async c => {
  const { sessionId, messageUuid } = c.req.param()
  const before = referenceCursor.optional().safeParse(c.req.query('before'))
  if (!isSessionIdWellFormed(sessionId) || !z.string().uuid().safeParse(messageUuid).success || !before.success) {
    return c.json({ error: 'Invalid reference' }, 400)
  }
  const actor = await agents.require(c.get('callerSlug'))
  const page = await readSharedSideChat(actor, sessionId, messageUuid, before.data)
  return page ? c.json(page) : c.json({ error: 'Reference unavailable' }, 404)
})

// A name, and nothing else: how a session was started and who started it are
// the app's to say, not the agent's.
const renameSchema = z.object({ name: z.string().trim().min(1).max(200) }).strict()

// Use an allowlist so a side chat created between this read and a helper's
// directory scan cannot expose its copied prefix through grep or "latest".
xAgentSessions.get('/', async (c) => {
  const { metadata, sessionIds } = await (await agents.require(c.get('callerSlug'))).sessions.summary()
  const names: Record<string, string> = {}
  for (const [sessionId, { name, sideChat }] of Object.entries(metadata)) {
    if (!sideChat && typeof name === 'string' && name !== '') names[sessionId] = name
  }
  return c.json({ names, sessionIds })
})

// PATCH /api/x-agent/sessions/:sessionId - rename one of the caller's sessions
xAgentSessions.patch('/:sessionId', async (c) => {
  const sessionId = c.req.param('sessionId')
  const body = renameSchema.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'Expected { "name": "<1 to 200 characters>" }' }, 400)
  const { sessions } = await agents.require(c.get('callerSlug'))
  // Before renaming: a rename of an unknown id would otherwise register one.
  if (!(await sessions.isKnown(sessionId, { excludeSideChats: true }))) return c.json({ error: 'Session not found' }, 404)
  await sessions.rename(sessionId, body.data.name)
  return c.json({ id: sessionId, name: body.data.name })
})

// DELETE /api/x-agent/sessions/:sessionId - delete one of the caller's sessions
xAgentSessions.delete('/:sessionId', async (c) => {
  const agentSlug = c.get('callerSlug')
  const sessionId = c.req.param('sessionId')
  const actor = await agents.require(agentSlug)
  const { sessions } = actor
  const metadata = await sessions.metadata(sessionId)
  if (metadata?.sideChat || (!metadata && !(await sessions.exists(sessionId)))) {
    return c.json({ error: 'Session not found' }, 404)
  }
  // The session the caller is running in is one of these, so an agent cannot
  // delete the conversation it is having; nor one a person is waiting in.
  // Deleting a parent also deletes its threads. Protect the caller even
  // when it is working in a child of an otherwise idle main session.
  const { activeSessionIds, awaitingSessionIds } = await actor.live()
  const busy = [...activeSessionIds, ...awaitingSessionIds]
  const children = busy.length ? await sessions.readMetadata(sessionId) : {}
  if (busy.some(id => id === sessionId || children[id]?.sideChat?.parentSessionId === sessionId)) {
    return c.json({ error: 'This session is running or waiting for input and cannot be deleted' }, 409)
  }
  if (!(await deleteSessionAndRecords(agentSlug, sessionId))) return c.json({ error: 'Session not found' }, 404)
  return c.body(null, 204)
})

export default xAgentSessions
