# Presence: who is here now

Presence says who has a session or a dashboard open **right now**, next to who took part in a session earlier. It is a live hint: nothing is written to the database and nothing is kept after people leave. The code is in `src/shared/lib/presence/` (schemas and the store), `src/api/routes/agent-presence.ts` (the two routes) and `src/renderer/hooks/use-presence.ts` (the browser half).

Auth mode only, and only for an agent a second person can open (the rule the member stack uses). Desktop and unshared agents send and show nothing.

## Where it shows

| Surface | What it shows | Reads |
|---|---|---|
| A session's header (`SessionPresenceRow`; the row is `PresenceRow` in `presence-row.tsx`) | Who is in the session now, who took part, and a list of everyone | Presence, the session, the members |
| A dashboard's header (`DashboardPresenceRow`) | Who has the dashboard open now, and a list with who has access | Presence, the members |
| The session rows on an agent's home (`RelatedSessions`, the same `PresenceRow` at `sm`) | Who is in each session now, then who wrote in it | Presence, once for the whole list (`usePeopleHereBySession`) |

Nothing else shows presence. The sidebar does not: an agent's member faces there and on its home say who has access, and its session and dashboard rows carry no faces.

The header rows leave the viewer out, who knows they are there. The rows on an agent's home draw the viewer like anyone else: that page is not the session, so they are here only when another tab of theirs is. A row fades everyone who is away, as the session's header does, so a session nobody is in shows every face faded.

## The three states

| State | Comes from | Where it shows |
|---|---|---|
| **Here now** | Presence (this document) | The row of faces, in full color and first; the list's first group |
| **Took part** | `message_author`: who wrote in the session, people and other agents (`getSessionRoster`; the session list carries the people) | The row, faded; the list's second group, with when they last wrote |
| **Has access** | The agent's members and member agents | The list's third group only |

Everyone is in exactly one group (`buildPresenceRoster`, `src/renderer/lib/presence-roster.ts`). How a face of each kind is drawn is one table, `AVATAR_FACE_KIND_CLASS` in `user-avatar-stack.tsx`: change the drawing there.

## Rules

- **Everyone who is here is shown, Viewers included.** The report route is behind `AgentRead`. There is no way to be here without being shown, and no personal off switch.
- **"Here" means the tab is visible, not merely open.** A hidden tab says "left" at once. Browsers slow timers in background tabs, so a hidden tab that kept renewing would flicker between here and away.
- **The session's own agent is never in the row.** Other agents that wrote in the session took part.
- **Only people can be here.** What counts as another agent being here is not settled, so nothing reports for an agent.
- **No history.** There is no "last seen". "Took part" comes from messages everyone in the session can already read.
- **The feed event is a hint.** It carries the agent's slug and nothing else. Who is where always comes from an authorized read.

## How it travels

1. **Report.** A visible tab posts `POST /api/agents/:id/presence` with `{ state: 'here', tabId, place }` when it arrives, again every 30 s (`PRESENCE_HEARTBEAT_MS`), and `{ state: 'left', tabId }` when the tab stops being anywhere: the page is hidden, goes away, or moves to a view that is not a place or to another agent (`usePresenceHeartbeat`, mounted once at the root). A move from one place to another in the same agent is a single `here` with the new place: the server moves the tab in one write and announces it once. A place is a session or a dashboard, and nothing else: a tab on the agent's home or its settings reports nothing. `tabId` is random per tab, so one person's second tab does not remove the first. A tab sends its reports one at a time, in order: sent side by side, a "left" could land after the "here" that followed it and hide the person until the next heartbeat. A session place must be one of the agent's own sessions (404 otherwise).
2. **Hold.** `reportPresence` keeps one strong AppState record per agent (`presence:agent`, key part the agent's slug) with an entry per tab. Every change is one conditional write through `reduceRecord`, so two tabs reporting at once cannot lose each other's entry. An entry counts for 75 s (`PRESENCE_TTL_MS`) from its last renewal; the record expires 75 s after its last write.
3. **Announce.** When who-is-where changed (not on a renewal, and not for a second tab in the same place), the route publishes `agent_presence_changed` on the agent's channel of the global feed. The notifications stream already sends an agent's events only to people who can open that agent, and checks again on every event.
4. **Read.** On the hint, the browsers that are showing that agent's presence refetch `POST /api/agents/presence/batch` (`useAgentPresence`; requests of one tick are sent together). A page that shows none (the app's home, an agent's settings) reads nothing. Every surface of a page reads the same agent, so they share one cache entry and one request. It answers each agent for itself (200 with the people and their places, 403, 404), with each person's name and image, so someone who is here without being a member (an admin) still has a face.

## Leaving

- A clean leave (route change, hidden tab, closed tab) is announced at once.
- Otherwise the entry runs out after 75 s. Expiry runs nothing. The next report to the same agent drops the entry and announces the change, so people reading that agent see it at the first report after the 75 s, which is within about 105 s when anyone else is still reporting to it (their next heartbeat is at most 30 s away). When nobody is, a reader learns from its own refetch, every 60 s: up to about 135 s after the last report.

## Limits

- Every tab writes to one record per agent, so a busy agent sees compare-and-set retries (`reduceRecord` retries up to 64 times). A write that loses all of them is not kept: the route answers as usual and the tab's next heartbeat tries again.
- A record holds at most 500 entries (`PRESENCE_RECORD_MAX`); a new tab's report past that is dropped, and that person is not shown.
- One person holds at most 8 entries in one agent's record (`PRESENCE_ENTRIES_PER_PERSON_MAX`). The tab id is the browser's to choose, so without this one person could fill the record and hide everyone else. A new tab past the bound takes the place of that person's own entry that runs out soonest. Only visible tabs report, so honest use stays far below it; a ninth visible tab would take turns with the oldest.
- One person may post 240 reports a minute over all their tabs and agents (`PRESENCE_REPORTS_PER_MINUTE`, a fixed window keyed on the user id). Past it the route answers 429 until the window ends, and the entries run out by themselves if it lasts.
- Entry expiry is judged by the clock of the process that reads, against a time another process may have written.
- Every change makes the browsers that are showing that agent's presence refetch (a session, a dashboard or the agent's home open). A member with nothing of the agent open reads nothing. Fine at team size; the client coalesces a burst into one read.
- A dashboard slug in a report is not checked against the agent's dashboards: that would cost a workspace listing per heartbeat. Two people on the same mistyped dashboard URL therefore show to each other in that page's header, and to nobody else.
- A dashboard opened outside the app's own page (its own window in the desktop app, or a new browser tab) has no header and reports nothing: the people looking at it there are not shown as here.
- The iOS app sends no heartbeat, so its users are never shown as here.

## What is signaled

A report that is not kept would otherwise look exactly like a person who is not there. Each one sends a warning through `captureMessage` (`signalPresenceReportDropped`, the reporter in `src/shared/lib/error-reporting/`), tagged `service: presence`, `operation: report`, the agent's slug and a `reason`:

| Reason | When |
|---|---|
| `record-full` | A new tab's report found the agent's record at 500 entries |
| `write-contended` | A write lost all 64 attempts to other writers |

The tags carry the agent and nothing about the person: no user id, email, session id or tab id. A report refused by the rate limit is answered 429 and not signaled. The browser reports nothing of its own: a failed or refused report is swallowed there (`post` in `use-presence.ts`), and the entry runs out.
