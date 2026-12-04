# A browser that goes away by itself

A cloud browser ends when its provider says so: Browserbase ends a session at the project's timeout (five minutes on the free plan), Steel at the session's. The container's own Chrome can crash. Until this existed nothing noticed: the container kept reporting the browser as active, the viewer reconnected to it in a loop, and the agent's next browser call failed with a connection error.

Chrome on the host is not covered here. The host sees its process exit and posts `/browser/notify-closed`, and a person closing their own Chrome meant to.

## Noticing

`agent-container/src/browser-watch.ts`. While a cloud or container browser is open, the container holds one auxiliary browser-level CDP connection to it, besides agent-browser's (one per session) and a viewer's screencast (while someone watches). With target discovery on it, the watch keeps the browser's pages (URL, title, order) without asking a browser that may no longer answer. The watch sends nothing else on it: a command could count as activity to a provider that times out idle sessions. The one exception is a probe after a browser call failed, since a socket can be gone without its close ever arriving.

Anything else that must hear the browser while it is open rides on that connection instead of opening its own: `watch.use(rider)` hands the rider every connection the watch makes, and the rider subscribes to its events and sets what it needs, but never closes it. The download watcher (`download-watcher.ts`) is one: it sets the download behaviour on each connection, and catches up on what it missed after a drop. When the first connect fails, `ensure()` tries again before browser actions, once per 30 s at most. When the last session leaves, the browser is left running but inactive (the next session launches it again), and the connection stays open until then, so a download under way still lands; a loss is not looked for then.

When the connection drops, `checkBrowserLoss` in `server.ts` decides what happened:

- the watch reconnects: it was the socket, not the browser, and nothing changes;
- the provider says its session ended (`POST /api/browser/host-browser-state` on the host → `CloudBrowserProvider.sessionState`), or the container Chrome's local endpoint refuses: the browser is **lost**, cause `ended` / `exited`. Browserbase reports an ended session's status; the platform proxy answers 404 for it instead, which counts as ended too;
- nobody answers for about 22 seconds (rechecks at 0, 2, 5 and 15 s): lost, cause `unreachable`.

A page closed up to two seconds before the drop still counts as open, because a browser shutting down closes its pages one by one before its socket goes.

## Lost

`markBrowserLost` drops the browser's state the way an external close does (viewers, agent-browser instances, requests only it could answer). A browser lost while it launched, before any session was on it, is let go there: there is nothing to restore. Otherwise it keeps a `LostBrowser` record in `browser-state.ts`: the pages, plus each session's ids, the tabs it opened and the tab it was on. It does not stop the browser: a cloud session that only stopped answering is the one a restore reconnects to.

The user sees it three ways, all carrying `BrowserLostSummary` (`browser-stream-protocol.ts`, `@shared/lib/browser-lost`):

- `browser_lost` on the viewer's socket, sent before the socket closes so the viewer does not reconnect;
- `browser_active` with `lost` on each session's stream, which the host relays (`live-session.ts`);
- `lost` in `/browser/status`, which names the sessions that were on it.

The drawer stays open with `BrowserLostPanel` in place of the page, offering Restore and Close. The page strip collapses to one Browser tab. A browser that only stopped answering is not said to have closed ("Lost connection to the browser"), and the panel does not promise typed text is gone: if it still runs, Restore reaches it as it was.

## Restore

`restoreLostBrowser` (`server.ts`) plans with `planRestore` (`browser-restore.ts`), in the lifecycle's turn:

1. Launch where the browser was. For a cloud browser that goes through the host, which reuses the provider's session while it still runs.
2. Keep every page that is still open: by target id (the same browser came back), else by exact URL.
3. Open the others again in background tabs. Blank pages are not reopened.
4. Attach each session again, under all its ids, and put it on its tab: it switches to a kept tab, or its own attach tab opens its page again.

A restore happens:

- **on the agent's next browser call.** The tool layer (`tools/browser.ts`) calls `/browser/restore` first when `browserRestorePendingFor(sessionId)`. `browser_open` restores from any session. A call that failed asks with `afterFailure`, which probes the connection first. Every restored session's next tool result starts with a `[Browser restored]` notice (`formatRestoreNotice`) saying what was seen and what was done: when the browser went and why, how many tabs came back, and which were fresh loads, so typed text and earlier refs are not carried over. It is written when that call takes it, so a session that calls long after another session's call restored the browser is told the time as of its own call. A browser that stopped answering and came back with its pages still open "was reached again", not "closed".
- **on the user's Restore** (`POST /api/agents/:id/browser/restore`).

`browser_close` (or the panel's Close) on a lost browser forgets that session's part of it. With no session left, it releases a cloud session that may still run. A session that ends while its browser is lost is forgotten the same way.

## Testing

- `browser-watch.test.ts`, `browser-watch.chromium.test.ts`: the watch and its riders against a fake connection, and against a real Chromium that is killed, shuts down, or downloads a file the download watcher hears on the watch's connection.
- `download-watcher.test.ts`: the download watcher on a fake link.
- `browser-restore.test.ts`, `browser-state.test.ts`, `tools/browser.test.ts`: the restore plan, the notice, the record, and the tool layer.
- `cloud-browser-provider.test.ts` (`sessionState`) and `browser.host-browser-state.test.ts` cover the host side.
- `use-browser-stream.test.tsx`, `session-tray.test.ts` and `e2e/specs/browser-stream.spec.ts` (lost → Restore) cover the renderer.
