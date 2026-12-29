# Session waits

A session can end its turn while something it started is still going: another agent it invoked, or a script on the user's machine. It is then idle, its container can sleep, and nothing polls. The host keeps a **wait** for it, a row that says what the session waits on, and starts the session's next turn with a notice when that is over.

A background Bash command, monitor or subagent is not a wait. It runs in the agent's container, inside the CLI process, and keeps the session active while it runs ([live/background-tasks.ts](../src/shared/lib/agent-actor/live/background-tasks.ts)). A wait is on something outside the container, so it must not.

## The pieces

| Where | What |
| --- | --- |
| `src/shared/lib/session-waits/` | The `session_waits` table and its schema. The only module that touches the table. |
| `src/shared/lib/services/session-waits/notice-delivery.ts` | What every wait shares: the claim, composing a notice once, sending it, retrying it, closing the row, telling the views. |
| `src/shared/lib/services/session-waits/kinds.ts` | `WAIT_KINDS`: one spec per kind of thing waited on. |
| `src/shared/lib/services/session-waits/index.ts` | What the app does with waits of any kind: list, stop, close with their session, sweep. |
| `src/shared/lib/services/x-agent/wait-notices.ts` | The `agent-session` kind. |
| `src/shared/lib/host/script-waits.ts` | The `host-script` kind. |
| `src/renderer/hooks/use-session-waits.ts` | The one list of waits every view reads. |

## A wait's life

1. **Opened** once the work is under way, by whoever started it (`sessionWaits.open`). The caller tells the agent whether it will be notified: a row that could not be written means it will not.
2. **Looked at** when something happens to what it is on, when the waiter's session is read, and by the sweep: a minute after start, and a minute after a notice that could not go.
3. **Over**: `sendFinishNotice`, under the wait's claim, composes the notice, stores it on the row, sends it, records that it went, and deletes the row. Every retry sends the stored text. A container that cannot be reached is tried again for six hours; a notice that was refused, or may have arrived, is never sent twice.
4. **Stopped** by the person instead (`stopWaitsOf`): the row goes first, so the notice is not sent, then the kind's `stopped` ends what is the wait's own to end. When the waiter is deleted its rows go, and each kind's `waiterDeleted` ends what was started for it, whether or not a row said so.

A wait outlives a restart of the app. What it is on may not: a kind's `look` decides what a waiter hears then.

## Views

The session read returns `waits` (`ApiSessionWait[]`), every wait in one shape, from each kind's `describe`. The activity card, the composer's Stop dialog and the wait's own Stop work from those fields alone, so a kind the client has never heard of is listed, named, timed and stoppable. `POST /api/agents/:id/sessions/:sessionId/tasks/:taskId/stop` takes a wait's id as it takes a background task's.

`use-session-waits.ts` adds what only the client knows, such as the called agent's name and face, and which drawer tab a row opens. That is dressing: a row must read well without it.

`waitingOn` is the older field, the `agent-session` waits only. The mobile apps read it. Keep it as it is.

## Adding a kind

1. Add its case to `waitOnSchema`, its key to `onKey`, and its name to the `kind` column's enum in `db/schema.ts` (a type only: no migration).
2. Write its `WaitKindSpec` and list it in `WAIT_KINDS`: `describe`, `look`, and, if stopping the wait must end something, `stopped` and `waiterDeleted`.
3. Open the row when the work starts, and call `sendFinishNotice` under `underWaitClaim` when it ends.
4. Say in `calleeLook` (`x-agent/wait-notices.ts`) what an agent waiting on *this* session hears about the pause.

No view needs a change.

## Scripts on the user's machine

`request_script_run` answers with the script's result when it ends within 30 seconds. One still running then moves to the background, as does one the agent asked to start there (`run_in_background`). The call returns a job id and the output so far, and a `host-script` wait opens with the job id as its row id: the agent's job, the wait and the app's row are one id.

- **Processes** (`host/script-process.ts`). A script leads a process group of its own, so stopping it stops what it started: asked first, killed after two seconds. A guard process in the group stops it when the app is gone, a crash included (not on Windows, where a script can outlive a crashed app). Output is read as it comes, and kept to its first 100,000 and last 900,000 characters per stream.
- **Jobs** (`host/script-jobs.ts`) are this process's table of what it can stop and read. The output of the latest 20 whose end was told stays readable with `get_host_script`.
- **When the call is over** (`scriptCallEnded`), a script it still waited for stops: a Stop, a dead runtime or an ended subagent took the call away, and nobody would hear of the script. One in the background by then is the session's, and a turn stop leaves it running, as it leaves background Bash. If the agent could never be told of the job, it stops too, because the request is still open and may be approved again.
- **Stopped by the person**, the agent is told without starting a turn, if its container is running: it was promised a notice, so it must not go on expecting one. A full stop throws away what is sent while it is under way, so then it is told once that stop is through (`sessionStopped`).
- **App quit.** Scripts stop. The notice that says so is stored on the row and goes after the next start.
