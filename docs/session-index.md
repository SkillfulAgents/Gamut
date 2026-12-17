# The session index

Each agent has a session index: one entry per session, holding what the app keeps about it (name, star, how it was started, its model binding, its automation outcome) and its transcript as last seen (last activity, birth time, size).

It replaced two things. `session-metadata.json` in the workspace held every session's metadata in one document that was rewritten whole on every change. The session summary cache held each transcript's stat in memory and rebuilt itself from a stat of every transcript after a restart and every five minutes. On a network volume with thousands of sessions both were slow: megabytes rewritten to rename one session, and thousands of round trips to list them.

## Who owns it

The agent's actor. The index is on its `SessionStore` (`store.index`), beside `files` and `config`, and everything outside the actor reaches it through `actor.sessions.*` like any other session operation.

Where the entries are stored is the actor's choice, behind `SessionIndexStorage` (`src/shared/lib/agent-actor/session-index.ts`):

- An actor in this process (`LocalAgentActor`) keeps them in the app database, table `agent_sessions`, through `db-session-index-storage.ts`. That module is the only one that reads or writes the table. The factory reset empties it with every other table.
- An actor that runs elsewhere (a Durable Object, say) implements the same seven operations on its own storage. It has no access to the host's database and needs none.
- Tests use `createInMemorySessionIndexStorage()`. One contract suite (`testing/session-index-storage-contract.ts`) runs against every implementation.

So do not query `agent_sessions` from a route or a service, do not join against it, and do not point a foreign key at it. A view across agents (the agents list) asks each actor.

An index is also the only *writer* of its agent's entries for as long as it lives, and it relies on that: it holds on to the entries it last listed (frozen, and handed to every reader as they are) until it next writes. Without that, every poll of the agents list reads and validates every row of every agent, which is tens of milliseconds for an agent with 20,000 sessions. So write through the agent's actor, never through a second store made for the occasion (`createLocalSessionStore(slug)` in a service or a test): the actor's index would not see the write.

## Two authorities

- **What the app keeps about a session**: the index is the truth. A change is a read-modify-write of one entry (`index.update`), safe against concurrent writers by compare-and-set, so the mutator may run more than once and must be synchronous and free of side effects.
- **Whether a session exists**: the transcripts directory is the truth. The CLI and the agent create and remove transcripts without telling the host, so every read that lists sessions first reconciles the index with the directory.

Reconciliation is cheap by construction:

| The directory… | A read costs |
|---|---|
| is unchanged since the last read (same mtime) | one stat of the directory |
| changed, or this is the first read after a restart | that stat, one listing of the directory, and one stat per transcript the index has **not** seen |

Local network storage may return a name without its type. The index checks new candidates and leaves previously indexed names alone on the usual read. Before removing metadata, it needs evidence of at least one transcript. If the listing gave only candidate names and no new file was confirmed, the index checks one survivor, then small batches if needed. A directory named like a transcript cannot by itself justify removing other sessions.

A transcript the listing lacks is confirmed gone by its own stat before its entry (metadata included) is dropped. A transcripts directory that is not there is no evidence of anything, and neither is one with no transcript in it (`index.canConfirmGone()`): a volume that went away can leave an empty directory at its path, and it must not cost every session its name. The price is that sessions really all removed by hand keep their entries until a transcript is written again or they are deleted in the app. The background prune of registrations whose transcript never came follows the same rule.

A directory's mtime cannot tell two changes in one tick of the filesystem's clock apart, and a network filesystem can tick as slowly as once a second. So an mtime is trusted to mean "unchanged" only once the directory has been listed a whole tick (`DIRECTORY_TICK_MS`) after that mtime was first seen, or when it was already long past by then; until that, every read lists the directory again (a listing, no stats). That is what catches a transcript removed by hand a moment after a listing. Independently, activity recorded for a transcript the index has not seen makes the next read list the directory again, whatever its mtime says (`index.lookAgain()`).

## Last activity

A session's last activity is **not** its transcript's mtime after the first sighting. Every transcript write the host knows of goes through `recordSessionActivity()` (`services/session-activity.ts`): a message sent, a stream frame received, an append, a rewrite. The index stores those behind the caller, and every read stores what is recorded first, so a read never answers with less than was recorded. A new place that writes a transcript must record it, or the session will not move up the list.

Recorded activity is not stored write by write. A streaming turn records one per complete frame, several a second through a run of tool calls, and each would be a statement of its own (a round trip, on D1). The index keeps the newest time per session and stores them together, leading edge and trailing edge:

- **A session's first write after an idle interval is stored as it is recorded.** "Idle" is per session: nothing of that session was handed to storage in the last `ACTIVITY_STORE_INTERVAL_MS` (5 s). So a session that wakes up moves in storage at once, also while another session of the agent is streaming, and a process that dies a moment later has not left it where it was months ago.
- **The writes that follow within the interval wait for the index's wakeup**, 5 s after the first of them. The actor arranges it (`SessionIndexDeps.storeActivityLater`): the local actor with a task-manager job per index (`session-activity-wakeup.ts`), an actor that runs elsewhere with its own alarm.
- **A read** stores first, as above.
- **A turn's `result` frame**: the live session calls `index.storeRecordedActivity()`, so a session at rest is stored as it was last written.
- **Shutdown**: `releaseAgentHandles()` stores what every index still holds, since a wakeup set before dispatch stopped is dropped with it.

`storeActivityLater` answers true only when the wakeup will come. It answers false when there is no task manager, and once dispatch has stopped (`taskManager().accepts()`), when the manager would take the wakeup and drop it; an index that is given no way to arrange one, or is told no, stores each write as it is recorded. That is what keeps a write recorded during shutdown: a transcript append that was in flight when the agents were released is stored when it lands, not left in memory.

So what is stored is never more than one interval behind what was recorded. A process that dies without shutting down (a crash, a kill, power loss) forgets at most the last 5 s of a turn that was still running, which leaves that session's last activity early by as much; it never leaves a session that was written to where it was before.

One store runs at a time, and what is recorded while it runs waits for the next of these rather than following it at once. The activity of several sessions goes out as one batch.

A send is recorded provisionally before the container confirms it (`recordProvisionalSessionActivity`): it shows in what is read, is taken back if the send fails, and is stored only once a real write follows.

## A registration without a transcript

A session is registered (an entry with metadata, no transcript) a moment before its first turn writes the transcript, and is listed from the registration meanwhile. One that is still alone after `NEW_SESSION_GRACE_MS` (an hour) is taken for deleted: it is left out of listings and removed in the background, after a stat confirms there is no transcript.

## `session-metadata.json` today

The file is the index's portable form (`services/session-metadata-file.ts`). Its only runtime reader is the local actor, which takes in one it finds in the workspace before it first uses the index (`beforeFirstUse`, once per workspace).

- **A full export** takes in a file still in the workspace first, then writes it into the archive from the index, each entry carrying `lastActivityAt`. It includes only transcripts that were in that snapshot. This keeps a side chat created during export from arriving on import without its parent link and transcript boundary. Nothing is written into the workspace.
- **A full import** takes the archive's file into the new agent's index and removes it from the workspace. `lastActivityAt` is trusted, since an extracted transcript's mtime is the time of the import; a transcript the file does not mention is statted when first listed. A template import never carries the file.
- **A workspace from an older build** has one. Data migration `0010-import-session-metadata` takes every local agent's file into its index and removes it. It reads only the file; the transcripts are statted by the first listing. While some agent's could not be taken in (an error, or a workspace with nothing in it, which is how one whose volume is not mounted looks), the migration answers `'incomplete'`, is not recorded, and runs again on the next boot. The actor's own check covers a file that appears later: a volume mounted after boot, an import that stopped before taking its file in, or a file an older build wrote after a downgrade.

Ingesting never replaces metadata the index already holds, so running it again over a half-ingested file changes nothing. A file that does not fit is set aside as `session-metadata.corrupt-<hash of its content>.json` (so taking it in again does not set it aside twice, and templates leave out every file with that prefix), and every entry of it that does fit is still taken: the file was the agent's to edit, and one bad entry must not cost the others their names. The same goes for a stored row whose metadata cannot be read: that session lists as one without metadata, and the agent's listing does not fail.

## The agent's own view

An agent used to read its sessions' names from the file, and could rename one by editing it. The file is gone from the workspace, so the session helpers in its container (`agent-container/bin`) ask the host instead, at `/api/x-agent/sessions`, with the agent's own proxy token (`SUPERAGENT_HOST_API_URL` and `PROXY_TOKEN` are in every tool call's environment):

- `GET /` returns names for the caller’s own sessions, including threads. The container lists and searches its local transcripts even when names are unavailable. Reading a transcript makes no host request. Forks may contain a copy of earlier main messages. The shared thread reader also includes human replies kept outside the transcript. Ordinary rename and delete operations still exclude threads.
- `PATCH /:sessionId` renames one. It takes a name and nothing else: how a session was started and who started it are not the agent's to say, which the file never enforced.
- `DELETE /:sessionId` deletes one, through `deleteSessionAndRecords()`, the same function the app's own delete uses, so the notifications, unread marks and pending wake go with it. A session that is running or waiting for input is refused, which covers the one the agent is in.

`manage-session.py rename|delete` is the helper for the last two. The token names the agent, so no request can reach another agent's sessions. An agent that removes a transcript file by hand still takes the session off the list (the next read reconciles), but leaves those side records behind.

To look at an agent's session metadata by hand, an admin reads `GET /api/debug/agents/:id/session-metadata`. The E2E suite does the same (`e2e/helpers/session-metadata.ts`).

## Tests

- A test file that builds local session stores or real actors needs a place for the index. With a database: `perTestDatabase()` (`db/testing/per-test-database.ts`). Without one: mock `db-session-index-storage` with `inMemorySessionIndexModule()`.
- A test that drives live sessions with the session service mocked usually mocks `services/session-activity` too. Recording activity stores it in the background, and a background failure (no database, or one closed by the test's teardown) fails a test run by design.
- `perf/` pins the file operations of the session routes under a simulated network volume. Tighten a budget in the same change that earns it.

## Threads

A thread has a durable `discussionId` and a fixed source message in main (`anchorMessageUuid`). Several threads can share the same source. The optional `childId` identifies the agent session that participates in one thread. The first saved reply captures the runtime settings from main. Opening the drawer alone creates nothing. When a person mentions the agent, the host links an agent session to that thread and records a receipt for the first question.

The source can be a human message or an agent answer. A native fork can include later turns through the latest safe completed turn at send time. The container verifies the inclusive boundary. When no safe boundary exists, the host prepares an empty child with a null boundary and sends the answer and a limited excerpt of recent visible activity. An older image that cannot prepare the reserved ID fails before delivery. Restart the agent on a compatible image to continue. Runs are independent and share the same agent workspace and tool effects.

The host reserves every child in the index before copying a transcript. If preparation was interrupted, the host records a retryable failure before removing the reservation that proves delivery never started. After delivery may have started, a retry needs proof of the exact first question in the child transcript. An unconfirmed child stays hidden. The human reply stays visible. A missing acknowledgment leaves delivery uncertain. Check the original receipt and never submit a new request ID automatically. Parent deletion also removes pending children.

Full agent archives store ordered human replies in paged `.gamut-threads/` entries, separate from the workspace. Import preserves display names and validated child bindings. Read receipts, provider connections and device ownership stay local. An unfinished request becomes canceled on import and cannot restart work.

### Drawer API

Use `/api/agents/:id/sessions/:sessionId/side-chats` with the original main session ID. Creating a sibling always uses this parent. Readers need access to the parent. Sending, renaming and stopping require agent user access. Only the parent can be deleted, which requires agent admin access.

| Request relative to the collection | Behavior |
| --- | --- |
| GET `/:childId/messages` | Use the main transcript page, delta and media-reference protocol. The actor verifies the accepted first question as a lower bound before returning rows or media. A cold read can scan back to find the boundary. A warm read verifies the cached offset. The agent reader reuses the same boundary even if the SDK merged the first two sends. |
| GET `/:childId/stream` | Follow this conversation with SSE. Supply `Last-Event-ID` on reconnect. Refresh the drawer list on parent `side_chats_updated` events and reconnect. |
| PATCH `/:childId` | Rename with `{ name }`. Deleting the parent removes its threads and their child sessions together. |

To stop an agent, cancel a queued invocation or resolve a tool request, use the ordinary session action with the child ID. The host checks that the child has joined, that its parent still exists and that the caller has the required role. New routes default to closed. Typing goes through the parent with the thread ID.

### Thread replies

Use `POST /threads/:discussionId/replies` under the main session for every reply. Send `{ anchorMessageUuid, requestId, text, invokeAgent }`. Generate a fresh thread UUID per sibling and a fresh request UUID per intentional reply. Reuse both on retry. A new reply returns 201 and a replay returns 200.

A new reply to an agent answer starts with a removable @agent. Opening a saved thread restores the draft or leaves the composer empty. To bring the agent into a thread, send `invokeAgent: true` with a matching mention in the prose. Plain replies from any participant queue behind the first request, including while the child starts. If joining fails, those replies stay visible and cannot start a child on their own. Starting a reply with a teammate selected from the mention picker uses main chat’s silent opener. It skips one agent turn, even if the agent is named later. The message remains available as context on a later turn.

A retry preserves the original routing decision. Only a definite failure allows a retry. Resubmitting a pending or uncertain reply checks for acceptance without sending it again. When a tab closes before acknowledgment, the drawer recognizes the same body, filenames and file contents. It reuses the request ID with `recoverRequest: true`. Only the original sender can recover the saved reply. A new upload path cannot change that reply or trigger another agent turn. A delivered reply never starts a second turn. Only the sender can cancel a queued agent request. Its human reply stays visible and later reads identify the canceled request. Each agent request carries its own cutoff for reading earlier thread messages.

Under the same main session, `GET /threads` returns source IDs, child bindings, titles, model, latest agent message IDs and combined per-person counts for message badges. The drawer calls `GET /threads/page` with optional `anchorMessageUuid`, `search` and `cursor`. It combines human and agent activity before filtering and sorting. Pages contain up to 50 threads, including those without an agent. Search checks distinct unmatched sources in one transcript pass. `GET /threads/:discussionId` returns the latest 50 replies oldest first and a `before` cursor. Use `GET /threads/:discussionOrAnchorId/source` to fetch the original message by thread ID or anchor UUID if it is outside loaded history. The database assigns each reply a stable position. Display order, read progress and in-thread request boundaries all use this position, even if client clocks disagree.

When a reply becomes visible, post `{ throughReplyId }` for a human reply or `{ throughAgentMessageUuid }` for an agent answer to `/threads/:discussionId/read`. One SQL row per viewer in `session_thread_reads` keeps both positions. Each advances independently. The host validates the latest agent UUID against the bound child and saves the corresponding count. A 409 means refresh before acknowledging. Shared activity stays in the session index.

A teammate reply lives outside the agent transcript. Retention removes the parent and children together only when every member is eligible. The actor rechecks recent human activity under the lifecycle locks. An agent cannot delete the parent while a child is running or awaiting input. Notification delivery starts after the reply commits. The inbox retains the thread ID and target reply ID for teammate replies and the parent session ID for agent threads. Reading main leaves the viewer’s teammate notifications intact.

### Explicit sharing

Use **Reply in main** to attach a removable link to a thread. The draft sends `sideChatReference` with `version: 2` and `discussionId`. The host verifies the parent and thread, resolves the source title and stamps the main message UUID. A queued send retains that identity. An unavailable reference returns 409 and leaves the draft editable.

The agent can run `python3 /opt/gamut/bin/read-side-chat.py <parent-message-uuid>` for the latest page, including later replies. Pass the opaque cursor with `--before` for earlier pages. If a long answer spans pages, prepend fragments with the same UUID until `textStart` reaches zero. Each read verifies the original main message and resolves the thread’s current child. This includes a child created after sharing. The reader merges visible agent turns with stored replies and omits duplicate requests. Sibling threads stay separate. Adding a reply does not start a turn in main.

A live link only changes access to conversation history. Files, memory and tool effects remain shared across the agent workspace.
