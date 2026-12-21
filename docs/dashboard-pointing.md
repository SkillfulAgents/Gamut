# Pointing on a dashboard

What the app draws at the elements of a dashboard: the agent where it is working, and its
outline on what it changed. Shared cursors are the next step and use the same foundation
(anchors).

## Anchors

The app cannot read a dashboard's page: in the desktop app the frame is another origin. Everything
drawn at an element goes through the script the API injects into every dashboard document
(`src/api/dashboard-inspector.ts`; protocol in `src/shared/lib/dashboard-inspect-schema.ts`).

An **anchor** is an element plus a point inside its box, as two fractions: `{ selector, fx, fy }`,
kept with the dashboard's own `route`. A point of the screen would not do: two windows differ in
size and the page reflows.

| Message | Direction | For |
|---|---|---|
| `selector` on a described element | page → app | A name that finds the element again: from the nearest ancestor with a plain, unique `id` or `data-testid` (or `body`), down `:nth-child` steps |
| `locate` request / result | app → page → app | Where a list of anchors are now: a box and `inView` per anchor found, and the page's URL |
| `layout-changed` | page → app | Scroll, resize or DOM change, at most ten a second, and only after the app's host-features message says `anchors: true` |
| `pointer-down` | page → app | Someone pressed inside the page; says nothing about where. Same condition. A card the app has open over the dashboard closes on it |

Every message is a Zod schema and is validated on receipt. The page answers only its trusted
parent, as before. The app says `anchors: true` only while it has something to draw, so a page
nobody draws on observes nothing.

The overlay (`src/renderer/components/dashboards/pointing/`) is the app's own, laid over the
frame with `pointer-events: none`; only its own buttons and cards take the pointer. An anchor
that is scrolled out of view, on another route, or no longer found is not drawn. The agent's
mark is the exception: it is drawn wherever its selector resolves.

A locate reply that has the same route and the same boxes as the one before changes nothing
in the app (`useDashboardAnchorBoxes` keeps its state), so a page that reports layout changes
ten times a second re-renders the overlay only when something it draws moved.

A selector survives restyling and new data. It does not survive the markup being rebuilt: then
the element is not found and nothing is drawn, though the row is still returned by the API.

## One table

`dashboard_work` holds every piece of work pinned to a dashboard element. The list, comments'
places and marks are in `src/shared/lib/dashboard-work/service.ts` and
`src/api/routes/dashboard-work.ts` (`GET …/dashboards/:slug/work`, `POST …/work/seen`).

| `kind` | Made by | Starts as | Holds |
|---|---|---|---|
| `comment` | A User or Owner, with the session their comment starts | `approved` | Only the anchor and the session: the words are the session's first message |
| `mark` | The agent, in a session with no row on that dashboard (work started from chat, or a second dashboard changed in the same conversation) | `approved` | Only the agent's mark |

The table also has a `request` kind, the statuses `pending`, `declined` and `withdrawn`, and the
columns `body`, `decided_by_user_id`, `decided_at` and `decline_reason`: those, and the
`notifications` columns `dashboard_slug` and `dashboard_request_id`, are used by the next pull
request (a Viewer's change request that the Owner decides), so that it needs no second migration.

A session has at most one row per dashboard (the unique index is agent, session, dashboard).

`approved` means the agent is at work in `session_id`. A row becomes `done` when that session is
no longer active: the host closes it when the turn ends (`session_idle` / `session_error`, in
`host/local-host-port.ts`), and a dashboard's read closes any the host missed (a restart, or a
turn that ended before the row was written). A closed row leaves the list 24 hours after
`closed_at`; on the dashboard, finished work leaves much sooner (see below). Rows go with their session and their agent.

The list read checks for approved work before loading live sessions. Active session IDs share
one JSON bind parameter so a large set stays within the D1 statement limit.

## Who sees it, and what is stored

Anyone with a role on the agent sees the agent and its marks (`AgentRead`, so a Viewer too). A
comment's place is written with the session the comment starts, so by a User or an Owner.

An anchor comes from a browser, is stored, and is then located in the page of everyone who
opens the dashboard. So the schema takes a selector only in the shapes the inspector writes
(`body`, `#id`, `[data-testid="…"]`, then `tag:nth-child(n)` steps) and a route only as a path
in printable ASCII. An anchor keeps 40 characters of the element's text (cut where the anchor is
made, with an ellipsis). The app makes an anchor through the same schema (`anchorAt`), so an
element it cannot name gets none.

A route is the dashboard's own, never the frame's whole path: what comes before the dashboard's
mount can be one viewer's credential for the frame, and a stored route is shown to everyone on
the agent and written to the agent. `dashboardRoute` finds the mount in the URL itself, by the
marker the runtime uses, and answers `/` when there is none. It never uses the mount the page
reports: a page can report anything. The schema also refuses a route that begins with `/api/d/`.

A comment's place travels with the comment: comment mode sends the anchor as `dashboardComment`
in the body of `POST /:id/sessions`, and the row is written where the session is created, in
the caller's name. There is no separate call, so there is no session to check ownership of, and
a place that cannot be stored never fails the comment (`dashboardCommentSent`).

Rows go with what they hang on: deleting a session, a dashboard (`DELETE /:id/artifacts/:slug`)
or the agent deletes its rows. A dashboard the agent removes by deleting its files keeps its
rows until they age out of the list.

The agent at its work and its marks show in every install, for the desktop app's one person too.

## The agent's mark

Nothing maps a file edit to a place on the page, so the agent says what it changed:
`mark_dashboard_change(dashboard, selector, note)` in the agent container
(`agent-container/src/tools/mark-dashboard-change.ts`) posts the container's
`dashboard-change-marked` event (`routes/agent-bootstrap.ts`), and the host stores the mark on
the calling session's row on that dashboard. A message that starts work from the dashboard gives
the agent the element's selector and asks it to call the tool (`mark-instruction.ts`). The system
prompt's dashboards section asks for the mark after any change to an existing dashboard, so work
asked for in plain chat is marked too.

A mark says "this changed", so the page has to show the change. A dashboard is served by its own
running server, which is not told that a file changed, and an agent that edits and marks without
`start_dashboard` leaves an outline on a page that still shows the old version. So the message and
the prompt ask for the restart before the mark, and the tool refuses a mark, once, while files of
the dashboard are newer than its server's last start (`DashboardManager.editedSinceStart`). A mark
after a restart is always taken: a dashboard may write files of its own.

The session id in the event is the container's word, so the host takes a mark only for a session
that is at work now (409 otherwise): a made-up id adds no row, and a closed row of another
session is not reopened. A conversation that changes a second dashboard gets a row there too,
and the row it already had stays where it was made. A mark that names a slug wrongly
leaves a row no dashboard reads, which ages out with the rest. The tool refuses a selector that
is the whole page (`html`, `body`, `:root`).

## What stays on the dashboard, and for how long

Work in progress stays: the agent at its element (the element is outlined while it works), and
a mark made by a turn that is still running. Finished work is a notice: its outline is shown for
4 seconds, fades, and is not shown to that person again, on any device.

The 4 seconds belong to work that is drawn on a loaded page and that nobody is reading
(`use-seen-dashboard-work.ts`). They do not run while the frame is loading or refreshing, while
nothing finished is on screen (its element is on another page of the dashboard, scrolled out of
the frame, or not found), or while the person reads it: a change's card open, or the pointer on
a finished outline's tag. The fade is switched by the same condition as the time, and each time
the time starts (again, or because another finished piece came onto the screen) every fade in
progress starts over on the elements as they are, so the fade and the removal end together and
an open card stays open. They run whether or not the tab is in front. A change's card is a Radix
popover whose trigger is the outline's tag, rendered inside the layer and kept within the frame.
Radix closes it on Escape or a press outside it in the app; a press inside the dashboard is
another document's, so the page reports it (`pointer-down`) and the card closes on that too.
Leaving the window does not close it. Which change's card is open is kept by the layer, so it
survives the frame's refresh when the turn ends.

How far a person has seen is kept per account in `dashboard_work_seen` (one row per person per
dashboard: `seen_through`). The list carries it (`seenThrough`), the app hides finished rows at or
before it, and after showing newer ones it reports the latest one it drew with
`POST …/work/seen`. It only moves forward and never past the server's now. It is one mark,
not a list: finished work that ended before something the person was shown counts as seen even if
it was never drawn for them (its element was not found, or the agent is hidden with the header's
switch).

When the agent marks a change, and when that work ends, an open dashboard refreshes its frame as
the header's Refresh button does, so the page shows the change (`changeSignal`, counted from this
view's own first read of the list). A reload loses what the person had done inside the page
(scroll position, a filter).

While a dashboard is captured for a comment's screenshot the layer is hidden, so the capture is
the dashboard alone.

## Telling people

- Open dashboards refetch on `dashboard_work_changed`, a hint on the agent's channel of the
  global feed.
