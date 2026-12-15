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

1. stops the old provider, so a listener on the same port closes first;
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
  - the local relay's settings, and whether its routes are on a port of their
    own or on the deployment's own address;
  - whether the platform is configured and connected;
  - what depends on the relay: custom webhook triggers and integrations with
    webhooks set up.
- `PUT /settings` saves the choice and switches. It is refused with 409 while
  the environment chooses, and with 400 for a local relay without a usable
  public URL. The local fields are kept when switching away, so choosing "This
  host" again starts from them.
- `POST /test` checks the public URL (`local/probe.ts`). The host issues a
  one-time code (AppState `webhook-relay:probe`, two minutes) and fetches
  `<public URL>/hooks/_probe?nonce=<code>`. The listener answers whether it
  issued that code. A pass proves webhooks posted to the URL arrive at this
  host. A failure says what answered instead: nothing, a timeout, an HTTP
  error or redirect, another server, or another Gamut host.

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
| `WEBHOOK_RELAY_PUBLIC_URL` | (required) | The public URL that reaches the listener, e.g. `https://hooks.example.com` or `https://example.com/gamut`. Endpoints are `<public URL>/hooks/<id>`. |
| `WEBHOOK_RELAY_PORT` | `47901` | The listener's port |
| `WEBHOOK_RELAY_HOST` | `0.0.0.0` | The address it binds |

By default the listener is a separate HTTP server, not a route on the app's API. Expose
only this port to the internet, through a reverse proxy, a load balancer or a
tunnel. It answers `/hooks/<id>`, with or without the public URL's own path in
front (a proxy may strip it or not), and `GET /healthz`. Everything else is 404.
It is available once the listener is open. If the port can't be opened, the
relay reports `listener_unavailable` and tries again (5 s, 30 s, 2 min, then
every 10 min). Its start never fails, because the relay is critical to boot.
Endpoints are kept in the database, so one can be disabled at any time. They
are minted only while the relay can receive (`requireAvailable`), as on the
platform.

A deployment whose own address is already public answers the routes there
instead of on a port. Its entry point calls `installWebhookInbound({ mode:
'mounted', listen })` once, before the relay starts (`local/inbound.ts`), and
Settings then offers no port or address. Cloudflare does this; see
[cloudflare.md](cloudflare.md).

For development, a Cloudflare quick tunnel gives a public URL with no account:
`docker run --rm cloudflare/cloudflared:latest tunnel --no-autoupdate --url http://host.docker.internal:47901`.
Enter the `https://….trycloudflare.com` URL it prints in Settings → Webhook
Relay, then use "Test public URL". `e2e/live/local-webhook-relay/run.mjs`
runs the whole relay through such a tunnel against a mock-agent app. It
covers signatures, filters, handshakes, Teams tokens against Microsoft's live
keys, limits, and switching off and back on.

### Receiving (`ingest.ts`)

`ANY /hooks/<id>` runs the platform proxy's pipeline
(`apps/proxy/src/webhooks/hooks.ts` in SkillfulAgents/platform), with the same
answers:

1. An id that isn't `whep_<uuid>`, or an unknown or disabled endpoint, gets the same 404.
2. A per-endpoint rate limit of 120 a minute (AppState fixed window
   `rate:webhook-relay-endpoint`) returns 429 with `retry-after`. It runs after
   the lookup, so random ids never create counters.
3. A body cap of 1,000,000 bytes returns 413. The body is read from the stream
   and the read stops at the cap, whatever `content-length` says.
4. Registration handshakes are answered before verification, since a profile
   is usually set only after registration. These are Slack `url_verification`,
   MS Graph `validationToken`, Meta `hub.challenge` and Dropbox `challenge`. An
   echo is `text/plain` with `nosniff`, capped at 8 KB. Zoom URL validation and
   SNS confirmations are recognized but get a plain 200: SubscribeURL is never
   fetched. Handshakes are kept and delivered as `kind: 'handshake'`. Slack's
   connector checks them against its secret.
5. Verification:
   - **HMAC profiles** (`verification.ts`). Algorithm, encoding, header,
     prefix, template over `{body}` `{timestamp}` `{webhook_id}` `{url}`
     `{method}`, replay tolerance and secret encoding. They cover GitHub,
     Stripe, Slack, Shopify, Linear, Square, HubSpot, Intercom and Standard
     Webhooks/Svix. A mismatch is 401 and keeps nothing. A stored profile the
     engine can't honor soft-fails to `verified: false`. `{url}` is the public
     URL the sender posted to, built from `WEBHOOK_RELAY_PUBLIC_URL`, never
     from the Host header.
   - **Microsoft Teams** (`microsoft-teams.ts`). The Bot Connector JWT must be
     RS256 from the Bot Framework, for this bot's app id, and name the
     activity's service URL. Its key must be endorsed for `msteams`, and the
     activity must be addressed to this bot and tenant. Keys come from
     Microsoft's published metadata, cached per relay. An Adaptive Card action
     gets its receipt on the same request. Other invokes, except file consent,
     are refused with 501. A Teams endpoint answers no unauthenticated
     handshake, and the bearer token is kept nowhere.
6. Filter (`filter.ts`): the endpoint's CEL expression over `body`,
   `headers`, `query`, `method`, `verified` and `content_type`. `false` keeps
   the delivery as `filtered` and never delivers it. An error fails open:
   the event is delivered with the error recorded. `matches()` and nested
   comprehensions are refused, and large bodies fail open for comprehensions.
7. Keep, then answer 200 `{"ok":true}` (or Teams' receipt). The envelope is
   the platform's (`webhookEnvelopeSchema`), so consumers can't tell the two
   relays apart.

`verification.ts`, `filter.ts` and `microsoft-teams.ts` are ports of the
platform's modules. Their tests are the platform's own suites. The platform's
recorded deliveries are in `local/__fixtures__/hooks`, and
`ingest.conformance.test.ts` replays each one against this ingest. When the
platform changes one of these, port the change and copy its fixtures over
unchanged.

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
- Durable deliveries across restarts, or across processes. The listener and
  the consumers live in one process, as in every deployment that uses it.
- Per-IP limits. Behind a proxy or a tunnel every request has the same address,
  so put IP limits in front of the listener.
