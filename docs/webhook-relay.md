# Webhook relay

The webhook relay is the host's one inbound path for third-party webhooks.
Webhook triggers and agent integrations (Slack, Teams, Linear, GitHub, iMessage,
Email, Telegram) mint public URLs ("endpoints") through it and register as
consumers of what arrives there. They never talk to a relay provider directly,
so each works with any relay. The code is in `src/shared/lib/webhook-relay/`.
The contract is `types.ts`.

## Providers

One relay per host:

| Provider | `kind` | How webhooks arrive |
| -- | -- | -- |
| `platform` (default) | `platform` | The platform proxy receives them at `/v1/hooks/<id>` and queues them. This host claims them, delivers them and acknowledges them. Without a platform proxy URL the host has no relay. |
| `local` | `local` | This host receives them itself, at `<public URL>/hooks/<id>`. |
| `none` | `unavailable` | Not at all. |

Which one runs is decided in `selection.ts`:

1. `WEBHOOK_RELAY_PROVIDER` in the environment, when it is set. It overrides
   the setting whole, and Settings shows the choice as locked.
2. Otherwise `settings.webhookRelay`, which an admin chooses in Settings →
   Webhook Relay.
3. Otherwise the platform relay.

A choice that can't be set up (local without a usable public URL) is
reported, and the host runs with no relay (`not_configured`). It never falls
back to another relay.

A relay's URLs are its own. Switching providers leaves every endpoint minted
under the other one without deliveries, as [agent-integrations.md](agent-integrations.md)
says for integrations. Switching back brings them back, because each relay's
endpoints stay where it keeps them. The local relay logs an endpoint a
consumer registers that it never minted.

## Switching at runtime

`getWebhookRelay()` returns one `SwitchableWebhookRelay`
(`switchable-webhook-relay.ts`) for the life of the process, and every
feature keeps it. It is a stopped relay until it starts. Then it resolves
the selection, builds that provider, registers the provider's tasks and
starts it. `reconfigure()`, which the settings route calls after saving,
resolves again. If the selection changed, it does these steps in order:

1. stops the old provider;
2. builds the new one and hands it every registration the features made, with
   each one's latest scope and endpoints;
3. starts it, and publishes its status.

Features keep their handles and don't notice. Starts, stops and changes run
one at a time, each reading the setting as it stands when it runs. Events the
old provider had received but not yet delivered stay with it: the platform's
come back when the host returns to the platform, and the local relay's are
lost. A setting that can't be read at start falls back to the environment or
the default, so the relay never fails boot.

Admin code reaches the switchable relay through `switchableWebhookRelay()`.
Features use `getWebhookRelay()`, which is the plain contract. A container reads
`kind` each time it starts (`WEBHOOK_RELAY_AVAILABLE`), so an agent sees a
switch the next time its container starts.

## Settings → Webhook Relay

An admin-only page (`webhook-relay-tab.tsx`) backed by `admin.ts` and
`/api/webhook-relay`:

- `GET /settings` describes the relay:
  - the relay in use, where it came from (environment, settings or default),
    its status and last error, and any configuration error;
  - the local relay's public URL;
  - whether the platform is configured and connected;
  - what depends on the relay: custom webhook triggers and integrations with
    webhooks set up.
- `PUT /settings` saves the choice and switches. It is refused with 409 while
  the environment chooses, and with 400 for a local relay without a usable
  public URL. The public URL is kept when switching away, so choosing "This
  host" again starts from it.
- `POST /test` checks the public URL (`local/probe.ts`). The host issues a
  one-time code (AppState `webhook-relay:probe`, two minutes) and fetches
  `<public URL>/hooks/_probe?nonce=<code>`. The host that answers says whether it
  issued that code. A pass proves webhooks posted to the URL arrive at this
  host. A failure says what answered instead: nothing, a timeout, an HTTP
  error or redirect, another server, or another Gamut host. It is offered where
  the server can fetch its own address (`canFetchOwnAddress`,
  [facts.md](facts.md)), so not on Cloudflare.

Before a switch that would cut off existing URLs, the page lists what depends
on the relay and asks.

## The shared parts

- **Contract** (`types.ts`). `register()` a consumer (an id, a scope, its
  endpoint ids, `accept()`). Mint, update, disable and inspect endpoints. Read
  `snapshot()` for availability, `unavailableReason` and `transport`.
- **Delivery** (`consumer-delivery.ts`, `RelayDelivery`). Both relays use it
  from the point where an event is on this host. It tracks which consumer owns
  which endpoint in which scope, and queues events per consumer. It offers them
  oldest first, a few consumers at a time. It reports each result except
  `retry` to the relay (the platform relay then acknowledges the event). A
  retried event waits out its own backoff on a `TaskManager` wakeup. A consumer
  that lets go still gets what it already has. A relay decides only how events
  reach the host and what settling one means.
- **Errors** (`errors.ts`). `WebhookRelayUnavailableError` means the relay
  can't do this now. `WebhookEndpointError` means the relay refused the request,
  with an HTTP status whatever the relay: 400 for invalid input, worded for the
  agent; 404 for an unknown endpoint; 409 at the active endpoint limit.
  `isEndpointLimitError()` tests for the 409.
- **`receivesComposioTriggers`**. Composio posts trigger events to the platform.
  Only the platform relay receives them. On any other relay, the Composio
  trigger tools say so and point the agent to `create_webhook_endpoint`.

## The local relay

`local/` holds the local relay. `LocalWebhookRelayService` wires it together.

### Configuration

In Settings → Webhook Relay ("This host"), or in the environment:

| Variable | Default | |
| -- | -- | -- |
| `WEBHOOK_RELAY_PROVIDER` | (unset) | `local` selects it, and locks the choice in Settings |
| `WEBHOOK_RELAY_PUBLIC_URL` | (required) | The public URL that reaches this host, e.g. `https://hooks.example.com` or `https://example.com/gamut`. Endpoints are `<public URL>/hooks/<id>`. |

### Where webhooks arrive

The app answers `/hooks/<id>` on its own port, beside its UI and API
(`src/api/routes/hooks.ts`), and hands each request to the relay
(`handleRequest`). It is outside `/api`, and no session applies: the id in the
URL is unguessable, and the relay checks signatures.

- **With sign-in** (auth mode), the workspace's own address works as the public
  URL.
- **Without sign-in**, anyone who can open the app can use it. Forward only
  `/hooks/` from the public address, for example in nginx:

  ```nginx
  location /hooks/ { proxy_pass http://127.0.0.1:47891; }
  location / { return 404; }
  ```

  Settings says so next to the public URL.

A public URL can have a path of its own (`https://example.com/gamut`). The
proxy has to strip it, so the app sees `/hooks/<id>`.

The app takes requests a moment before its services start. Until the relay
runs, and while it switches or shuts down, `/hooks/` answers 503 with
`retry-after`, because some senders give up on a webhook after a 404. While
another relay runs, every id is 404.

Endpoints are kept in the database, so one can be disabled at any time. They
are minted only while the relay runs (`requireAvailable`), as on the platform.
On Cloudflare the requests reach the relay the way other live requests do; see
[cloudflare.md](cloudflare.md).

For development, a Cloudflare quick tunnel gives a public URL with no account:
`docker run --rm cloudflare/cloudflared:latest tunnel --no-autoupdate --url http://host.docker.internal:47891`.
Enter the `https://….trycloudflare.com` URL it prints in Settings → Webhook
Relay, then use "Test public URL". Such a tunnel exposes the whole app, so use
one only with a throwaway data directory. `e2e/live/local-webhook-relay/run.mjs`
runs the whole relay through such a tunnel against a mock-agent app. It
covers signatures, filters, handshakes, Teams tokens against Microsoft's live
keys, limits, and switching off and back on.

### Receiving

`ANY /hooks/<id>` is handled by the
[`webhook-ingest`](https://github.com/SkillfulAgents/webhook-ingest) package,
which the platform proxy uses too. So a sender gets the same answers, and a
consumer the same envelope (`webhookEnvelopeSchema`), from either relay. The
package owns:

- the order of checks, and what each failure answers;
- registration handshakes (Slack, MS Graph, Meta, Dropbox);
- signature profiles, and the Microsoft Teams token check;
- the filter language and its limits;
- the body cap and the envelope.

It also has the rules for endpoint names, showing a profile without its secret,
delivery previews and filter dry runs. Change any of these there, with a test,
release it, and raise the version in both repositories' `package.json`. Don't
add a check in front of it here.

The relay gives it the rest (`handleRequest` in `local-webhook-relay-service.ts`):

- the endpoint, read fresh from the database;
- a rate limit of 120 a minute per endpoint (AppState fixed window
  `rate:webhook-relay-endpoint`). It is counted after the lookup, so random ids
  never create counters. If AppState fails, the delivery is admitted;
- `keep()`, which logs a delivery and hands it on, or answers 503 with
  `retry-after` when nothing can take it;
- the URL the sender posted to, built from the configured public URL, never
  from the Host header. Profiles that sign the URL are checked against it.

Handshakes are delivered too (`kind: 'handshake'`): Slack's connector checks
them against its secret.

### Delivering

A kept event goes straight to the consumer that owns its endpoint in the
endpoint's scope (the scope that minted it), as a platform claim would.
Otherwise it waits in memory for one to register, or for room in its queue,
and is handed over in order. A wait is bounded by 200 events per endpoint,
2,000 in all and 24 hours. Waiting and claimed deliveries share a 32 MiB budget. When it can't wait, the sender gets 503 with
`retry-after` and sends it again later. Handshakes are still answered when
the relay is full.

Deliveries are not stored: a restart loses what hadn't been delivered yet. The
recent ones (50 per endpoint, 32 MiB in all) are kept in memory, filtered ones
included, for `inspect_webhook_events` and filter dry runs. Their statuses are
the platform's: `pending`, `claimed`, `consumed` and `filtered`.

### Endpoints

Each endpoint is an app record, `webhook-relay-endpoint:<id>`, holding its
scope, name, status, verification profile (secret included) and filter. It is
read fresh on every delivery. The secret never leaves the relay: endpoints are
returned with `verification.has_secret`. Profiles and filters are validated
with the platform's rules and words. A host has at most 100 active endpoints.

### What it doesn't do

- Composio trigger instances (`ti_…`). See `receivesComposioTriggers` above.
- Durable deliveries across restarts, or across processes. The relay and
  the consumers live in one process, as in every deployment that uses it.
- Per-IP limits. Behind a proxy or a tunnel every request has the same address,
  so put IP limits in front of it.
