# Team directories

An admin connects a Slack or Microsoft 365 directory in **Settings → Team Directory**. Its people who aren't on Gamut can then be found wherever an agent is shared or a teammate is mentioned, both of which read `GET /api/agents/:id/access/search-users`. The code is in `src/shared/lib/team-directory/`. The original Slack implementation is SUP-1563. The Microsoft 365 directory is SUP-1770.

## Providers

A provider implements `TeamDirectoryProvider` (`types.ts`) and is listed in `registry.ts`:

- `info` describes its connect form: fields, setup steps and an optional setup link. The Settings tab draws the form from this alone.
- `credentialsSchema` validates what the form posts. The result is stored sealed.
- `verify(credentials)` checks the credentials and names the workspace (`tenantId`, `tenantName`, and `notices` for what works but is limited, like a missing optional scope). It throws `DirectoryConnectError` with a message the admin can act on.
- `open(connection)` returns a `TeamDirectory`:
  - `listUsers()` returns everyone in the directory.
  - `notifyUser?()` is optional, for providers that can message a person. It gets a `DirectoryMessage` (headline, optional quote, link) in plain text and formats and escapes it itself.

The provider leaves out non-people: bots and app users, guests, people invited but not joined, and deactivated accounts. It reports `emailVerified` only when the provider vouches for the address.

Nothing outside `providers/` may branch on which provider it is. This covers search, merging, the cache, the routes and the UI. A second provider only implements the interface and registers itself. `testing/fake-directory-provider.ts` is a test-only provider that goes through every one of those paths; the tests run it alongside Slack to show this.

### Slack

The Slack provider (`providers/slack.ts`) uses a bot token (`xoxb-`) with `users:read` and `users:read.email`, plus `chat:write` and `im:write` to DM invitations (`providers/slack-directory-app.ts`).

- **Usually Gamut makes that app.** The admin pastes the refresh token of an app configuration token, and one Install connects the directory. See [Connecting with one token](#connecting-with-one-token).
- **Or an admin makes it by hand.** "Use a Slack app you already have" takes a bot token. Settings links to Slack's "create an app" page with a manifest that asks for the four scopes. A token without the DM scopes still connects, with a notice that invitations won't go by DM.

The rest is the same either way:

- `verify` calls `auth.test` and reads the granted scopes from `x-oauth-scopes`. If that header is missing, it asks for one page of `users.list` instead.
- The tenant is the Enterprise Grid id when there is one, because user ids span a grid's workspaces. Otherwise it is the team id.
- `listUsers` pages through `users.list`, 200 at a time, up to 5,000 people.
  - It leaves out deleted users, bots, app users, Slackbot, restricted and ultra-restricted users (guests), and invited users.
  - A user's email counts as verified only when Slack sets `is_email_confirmed`.
- A 429 is waited out (Retry-After) up to three times.
- `notifyUser` opens a DM (`conversations.open`) and posts the message there (`chat.postMessage`), escaping `&`, `<` and `>`.

### Microsoft 365

Register a single-tenant Microsoft Entra application. Add the workspace’s public URL followed by `/api/team-directories/invites/callback` to its **Web** redirect URIs. Grant admin consent to the Microsoft Graph **application** permission `User.Read.All`. Enter the tenant ID, client ID and client secret value in **Settings → Team Directory → Microsoft 365**.

People search reads Graph’s paginated users collection and includes enabled human members with a tenant-assigned user principal name. The provider uses the tenant ID and Microsoft user object ID to address the person. Search alone lets owners share agents and mention colleagues.

To deliver invitations in Teams, register a single-tenant Azure Bot with that application's client ID and enable its Microsoft Teams channel. Publish a personal, notification-only Teams app in the organization's app catalog. Set `bots[].botId` and `webApplicationInfo.id` to the Entra client ID and `webApplicationInfo.resource` to the application's resource URI. Enter the published **catalog ID** in the directory connection. Graph returns that ID on publication, or a catalog reader can find it with `GET /v1.0/appCatalogs/teamsApps?$filter=externalId eq '<manifest-id>'`. [Microsoft Graph catalog lookup](https://learn.microsoft.com/en-us/graph/api/appcatalogs-list-teamsapps?view=graph-rest-1.0)

Install the notifier in recipients' personal Teams apps through an installation policy, or grant its Entra application `TeamsAppInstallation.ReadWriteSelfForUser.All` with admin consent. Gamut first opens a personal conversation using the recipient's Entra object ID. When Teams reports a forbidden conversation, Gamut requests installation of that specific notifier for that person and retries opening the conversation before sending. An admin can copy the link from **Settings → Users** if the recipient's Teams policy blocks delivery. [Microsoft’s proactive installation guide](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/proactive-bots-and-messages/graph-proactive-bots-and-messages)

## Storage

`team_directories` holds one row per connected workspace, unique on `(provider, tenant_id)`.

- Credentials are AES-256-GCM sealed under a key derived from the deployment's auth secret (`credentials.ts`). They are bound to the provider and tenant.
- Connecting a workspace that is already connected replaces its credentials and bumps `revision`.
- `status` / `error_message` describe the last listing.

People are never stored.

## The cache

`cache.ts` keeps each directory's listing in AppState: the eventual namespace `cache:team-directory`, keyed by directory id and credentials revision.

- **Fresh for 10 minutes.** After that, the cached list is answered at once and a new listing runs in the background (`background()`).
- **Nothing cached yet.** A typed search waits up to 2.5 s for the listing and answers without that directory if it runs over. An empty search (the picker opening) only starts the listing, so the next keystroke finds it.
- **A failed listing** keeps the last good one, is not retried for a minute, and sets the directory's status to `error` with the message. The status is written only when it changes.
- **Concurrent searches** in one process share one listing (a process-local map of Promises). Two processes may both list a stale directory; the later write wins.
- **Expiry.** Entries expire 6 hours after the last write. Disconnecting deletes the directory's entry.

## Search

`search.ts` does all the matching, the same for every provider:

1. Read every connected directory's cached listing.
2. Merge people by **verified, lowercased email**. The first directory to list a person names them; later ones only fill in a missing avatar. People without a verified email are left out: an unverified address could be anyone's, and it can't safely name the account they sign in with later.
3. Rank by name prefix, then a word or email prefix, then a substring.
4. Drop anyone whose email belongs to an account of any status, chunked by 90 because D1 binds at most 100 parameters. Those people come back as accounts instead.

`invite-candidates.ts` puts accounts first (`kind: 'user'`), then directory people (`kind: 'directory'`, `notOnGamut: true`, `directoryRef: { directoryId, remoteId }`). Directory people are included in auth mode only, since local mode has nobody to share with. The endpoint is `AgentAdmin`, so only people who can share the agent see them. The types are in `candidate-schema.ts`, shared with the renderer.

## Routes

`/api/team-directories` (`src/api/routes/team-directories.ts`, admins only):

| Method | Path | |
|---|---|---|
| GET | `/` | Providers (`info`) and connected directories, without credentials |
| POST | `/test` | Verify `{ provider, credentials }` without saving |
| POST | `/` | Verify and connect (or replace the credentials of the same workspace), then list it in the background |
| POST | `/install` | Connect with app-creation credentials alone: `{ installId, url }` ([Connecting with one token](#connecting-with-one-token)) |
| GET | `/install/:installId` | How that install went: `pending`, `connected`, `cancelled`, `failed` or `expired` |
| GET | `/install/callback` | Where the provider's install page returns. Public: the one-time state identifies the install |
| POST | `/:id/refresh` | List now: `{ ok, userCount }` or `{ ok: false, error }` |
| POST / DELETE | `/:id/provisioning` | Add or replace / remove the credentials for agents' apps ([Agent apps](#agent-apps)) |
| DELETE | `/:id` | Disconnect, drop the cached listing, and delete the app Gamut made for it |

Connecting and disconnecting are audited as `team_directory`.

Under `E2E_MOCK=true` the registry also has a **Demo Directory** (`testing/e2e-directory.ts`) with a fixed roster, for the auth E2E suite (`e2e/auth/specs/team-directory.spec.ts`) and PR screenshots. It connects with any key (its install page is the host's own callback, so the window comes straight back), or by hand with the token `acme-token`.

## Connecting with one token

`directory-app.ts`. When a provider's `provisioning` has `directoryApp` (`create`, and `completeInstall`, which returns the directory's credentials), Settings offers its credentials as the way in. For Slack that is the refresh token of an app configuration token, the same one agents' apps need.

A provider with `httpsRedirectsOnly` (Slack) is offered this way only when the host's public URL (`HOST_PUBLIC_URL`, else the first trusted origin) is HTTPS, since its install page returns only there. Otherwise, as on a desktop app at `http://localhost`, Settings shows the provider's own form. `POST /install` checks the same before verifying anything, so a token is never spent on an install that can't return.

The admin's steps:

1. **Paste.** Settings → Team Directory: open Slack's Your Apps, generate a token for the workspace, paste its refresh token, Continue (`POST /install`).
   - The host verifies the token, which rotates it once, then creates the directory's app with the host's callback as its redirect URL (`apps.manifest.create`; the app has no events, so no webhook relay).
   - The pending install is held in AppState under a random id (`oauth:directory-app-install`), with the rotated credentials and the app sealed. The provider's page carries `<id>.<secret>` as its `state`; only the secret's digest is stored.
   - A failure from here on needs a new token, since the pasted one has been rotated.
2. **Install.** One click opens the provider's install page in a window (the system browser in the desktop app).
   - The callback checks the secret, consumes the install and exchanges the code (`completeInstall`). What it gives is the directory's credentials (Slack: the bot token).
   - The provider's own `verify` names the workspace, the directory is saved, and the provisioning credentials and the app (`directory_app`, sealed) are stored on its row. Agent apps are ready from then on.
   - Settings polls `GET /install/:installId` and closes the window once the install is done.
3. **Done.** The directory is listed straight away, like one connected by hand.

Other cases:

- **Declined, or the window closed.** The install stays, so the same Install button can try again until it expires.
- **Start over.** `DELETE /install/:installId` ends the install and deletes its app. The form forgets the pasted token, which was spent.
- **Never finished.** After 30 minutes the install can't be finished any more, and its app stays in Slack until someone deletes it there.
- **Failed.** An install that can't connect the directory deletes the app and reports why. Once the directory is saved it is reported connected; if storing the token and app fails after that, a notice says to add the token under Agent apps.
- **Reconnected.** Connecting a workspace again deletes the app Gamut made for it before. The swap is a compare-and-set on `directory_app`, so two installs finishing at once each replace what they read.
- **Disconnected.** `DELETE /:id` deletes the directory's app after responding (`directoryAppCleanup`). It reads what it needs before the row goes and never waits on the provider: credentials that are due are renewed in the background, since nothing else renews them once the directory is gone. When the directory has no app-creation credentials left (an admin removed them), the response says `appLeftBehind` and Settings tells the admin to delete the app themselves.

## Invited users

Someone who isn't on Gamut yet becomes a real `user` row with `status: 'invited'` the first time someone shares an agent with, or mentions, them (`invited-users.ts`). Browsing a directory writes nothing.

- **The row.** It is named by a verified, lowercased email, has no account (so nobody can sign in as it), `emailVerified: false` until they join, and records `invitedByUserId` and the directory person (`directory_provider`, `directory_tenant_id`, `directory_remote_id`). An existing user row is reused. An identity-bound invitation may reuse a pending row only when provider, tenant and remote user ID all match. Two concurrent invites land on one row (`insert … on conflict do nothing`, then read by email).
- **Everything else is unchanged.** `agent_acl`, mention chips and `notifications` key on `user.id`, so access granted and mentions made before they join are simply there when they do.
- **Sharing.** `POST /agents/:id/access` takes `{ directoryRef, role }` as well as `{ userId, role }`. The mention menu calls `POST /agents/:id/access/invitees { directoryRef }` when a directory person is picked, so the chip names a user id like any other; the share dialog that follows passes `notify: false`, because the mention tells them itself.
- **Telling them.** A share or a mention of an invited user sends a DM through the directory they came from (`notifyInvitedUser`), when it has `notifyUser`, with a link to join. An identity-bound invite opens the directory verification below. Other invitations open sign-up with the email filled in (`/?join=<email>`). With no channel nothing is sent; the notification still waits in Gamut. There is no email sender (self-hosted has no SMTP), so email is not a channel yet.

### Claiming

`auth/claim-invited-user.ts`. The status flip is the claim (`update … where status = 'invited'`), so of two racing sign-ins one claims. A claim sets the role (the Platform role on a platform-controlled deployment, else the default role), applies admin approval when it is on (banned, pending approval, as a new member would be), sets `emailVerified` when they signed in with SSO (the provider vouched for the address), adds them to the Team Brain, and refreshes their agents' rosters.

- **Directory identity.** A provider can require verification before an invited user can link an account. For Microsoft 365, the invite link opens tenant-specific Entra authorization with PKCE and a nonce. The signed ID token must match the client ID, tenant and invited user object ID. A short-lived, HTTP-only browser cookie then authorizes a normal Gamut signup or SSO account link for that single invitation. Both account-creation paths check the proof before writing. The workspace's usual signup and approval policies still apply.
- **SSO (OIDC, Google, Platform).** Better Auth links the login to the row by email (implicit linking). Linking fires no `user.create`, so the claim runs in `databaseHooks.account.create.after`. On a Platform sign-in that hook still runs inside the request's role context (`platform-role.ts`), which is how the Platform role reaches a linked row. An existing *active* user who links Platform keeps their role, as before.
- **Sign-up.** An email sign-up with an invited address claims the row instead of making a user. The enforcement middleware (`api/middleware/auth-enforcement.ts`) finds the invited row by email. It lets the sign-up through while sign-ups are invitation-only or limited to domains (the share was their invitation), but not while they are closed, which a platform-controlled deployment always is. `invited-sign-up.ts` then adds the credential account in one conditional statement (only while the row is invited and has none), claims, and signs in as Better Auth's sign-up would have. For providers with ordinary email invitations, email verification follows the app-wide signup policy. The sign-in page opens on sign-up from the DM's link, even where sign-up is otherwise invitation-only.
- The user-create hooks skip invited rows; invited rows are made outside Better Auth anyway.

### Not members yet

Invited users are left out of: the Users tab list and count (Better Auth `list-users` filtered on `status`, which is declared as a user field; they are listed apart, removable), "everyone in the workspace" (`addAgentUsers` with no ids), who an agent acts for (`countOtherMembers`), email-integration allow-lists, and web push and APNs (`getPushableAgentSlugs`). In search they are accounts with `notOnGamut: true`; in rosters they carry `invited: true` ("Invite pending").

## Agent apps

Slack and Microsoft 365 directories can create a branded app for each agent. Once an admin enables **Agent apps**, an agent owner can create a Slack app and install it in the workspace, or create a Teams bot and app package. Teams publishes the package directly or submits it for administrator review, depending on the directory’s catalog grant. Once published, the owner can install it from Teams. Manual setup remains available. Both providers use the `AgentIdentityProvisioning` contract and the host implementation in `provisioning.ts`.

### Credentials

They are sealed on the directory's row, apart from its own (`provisioning_credentials`, migration 0066), because they rotate and the people cache must not move with them. A directory [connected with one token](#connecting-with-one-token) has them from the start. For one connected by hand, an admin adds them under **Agent apps** in Settings → Team Directory.

- **Rotation.** `needsRotation` says when stored credentials are due: for Slack, an hour before the 12-hour app configuration token expires. They are rotated then, before any use, and by the `team-directory-provisioning` service's pass every 6 hours, so the chain survives weeks with no new apps.
- **One rotation at a time.** Rotations go through the lease `claim:team-directory-provisioning` per directory: Slack's rotation retires the old refresh token, so two at once would break the chain.
  - The holder decides from what is stored once it holds the lease (the holder before it may have just rotated).
  - It confirms the lease for the request's timeout before it sends.
  - It saves the new pair before anything uses it, conditional on `provisioning_revision`. A pair an admin added meanwhile stands.
- **A broken chain** (`ProvisioningCredentialsError`) marks the directory `needs_reconnect` with the reason. Installed apps keep working with their own bot credentials. To resume app creation and updates, an admin replaces the Slack configuration token or signs in to renew the Microsoft catalog grant. An outage or rate limit leaves the pair as it is for the next pass.

### The setup flow

1. **Describe.** `GET …/providers/:provider/setup` adds `provisioning: { directoryId, workspace }` when an active directory can create that provider's apps and the provider receives webhooks. Any agent owner may use it.
2. **Create.** The setup form posts the usual input with `provision: { directoryId, name, description?, backgroundColor?, icon? }`. `icon` is the agent's avatar as a base64 PNG, rendered by the browser as for the manual "Download icon".
   - `prepareIntegrationSetup` takes `provision` out of what the provider sees. It requires webhooks.
   - It mints the relay endpoint, then has the provisioner create the app with that webhook URL and the host's OAuth callback.
   - It configures the relay to verify the app’s incoming requests.
   - It stores the provider's fields (Slack's `signingSecret`) and `provisionedApp` (`agent-integrations/provisioned-app.ts`, host-owned). A Slack installation waits for authorization in the `disconnected` state. A Teams installation starts listening for authenticated installation and message events.
   - An interrupted Teams request retains its endpoint and app so the owner can resume setup. The Slack flow releases the resources if creating the integration fails.
3. **Install.** `POST /:integrationId/authorize` opens the published catalog app for a Teams installation. For Slack it returns the install URL with a one-time `state`, held in the strong AppState namespace `oauth:agent-app-install` for 30 minutes.
   - The callback consumes the state, then exchanges the code (Slack's `oauth.v2.access`) and writes the result (Slack's `botToken`). The installation goes `active`, and the host resumes it.
   - A replayed callback finds no state.
   - Installing with no click at all needs Slack's partner-only `managed_apps:install`.
4. **Rename and icon.** `POST /:integrationId/app { name?, icon?, outlineIcon? }`. Slack updates `display_information.name` and `bot_user.display_name` in its manifest and sets the icon with `apps.icon.set`. If Slack cannot set the initial icon, the integration page offers **Set icon**. Teams publishes or submits a new package version. Its installed app keeps the original catalog ID while a separate revision awaits review.
5. **Delete.** `cleanupIntegrationResource` disconnects the integration and asks the provider to remove its app. If the provider cannot confirm removal, the integration page warns the owner to check the provider’s admin settings.

The client receives `directoryId`, `installed`, `name`, `iconSet` and an optional settings URL. An externally installed app also reports its publication status and whether the provider accepted a reply to an authenticated sender. The integration page's **App** card (`provisioned-app-card.tsx`) is the same for every provider.

### Slack specifics

`providers/slack-provisioning.ts`.

- **Credentials.** The admin pastes only the refresh token (`xoxe-…`): `tooling.tokens.rotate` takes nothing else and returns the access token (`xoxe.…`) and when it expires, so verifying is one rotation. Pasting the access token instead is refused with a message that says so. Added to a connected directory, the token must be for its workspace (a grid directory spans its workspaces); connecting one, it names its own.
- **Apps.** An agent's app uses the manifest from `slackAppManifest` (the same one manual setup prefills), the directory's own app `slackDirectoryAppManifest` (four scopes, no events); both add `oauth_config.redirect_urls`. The directory's app gets the Gamut logo as its icon (`slack-directory-icon.ts`, inlined like the vCard photo), best effort. `apps.icon.set` is multipart. `apps.manifest.export` / `apps.manifest.update` rename, and `apps.manifest.delete` deletes.
- **Limits.** The Manifest API is marked beta. `apps.manifest.create` and `apps.icon.set` are Tier 1 (about one a minute); apps are made one at a time from the setup form, so there is no queue yet.
- **Apps made by hand** have only a bot token, and Slack has no API for a bot to rename itself. The connector records the app's id (`auth.test` → `bots.info`, host-owned `appId`), and the integration page links to the app's settings in Slack instead.



### Microsoft Teams traditional apps

For app creation, grant the Microsoft 365 directory application the Graph application permission `Application.ReadWrite.OwnedBy` with tenant admin consent. Register `Microsoft.BotService` in the chosen Azure subscription and give the directory application permissions to manage Azure Bot resources in the designated resource group. Enter that group and subscription under **Settings → Team Directory → Agent apps**. Register the Web redirect URI shown there on the same Entra application. [Entra application upsert](https://learn.microsoft.com/en-us/graph/api/application-upsert?view=graph-rest-1.0)

The publishing account signs in once with delegated catalog access. Direct publication uses `AppCatalog.ReadWrite.All` and a Teams administrator. Submission uses `AppCatalog.Submit` and leaves the package pending administrator review. Gamut requests `offline_access` to renew the grant. A directory configured for people search alone offers the manual Teams wizard. [Microsoft Graph catalog publication](https://learn.microsoft.com/en-us/graph/api/teamsapp-publish?view=graph-rest-1.0)

A directory-created Teams app uses a single-tenant Entra application and service principal, an Azure Bot with the Teams channel enabled, and the same branded package as a manually configured agent. Each creation has a request ID bound to the agent and directory. The host keeps the original request, relay binding and provider checkpoints sealed in an `app_records` row while creation is in progress. An AppState lease coordinates attempts. The relay starts with a private verification key and switches to Microsoft verification for the assigned app and tenant before the runtime listens. Committing the integration retires the checkpoint.

Pending setups return their original request ID when the wizard reopens. Editing or reconnecting the directory resumes the same app. After catalog approval, the native install link uses the organization catalog ID. A verified installation event or inbound message confirms installation. A successful outgoing message to a conversation learned from an authenticated inbound message confirms a round trip.

### Microsoft Teams Agent Factory (Frontier)

In **Settings → Team Directory → Agent apps**, an administrator can choose **Agent Factory (Frontier)** for new agents. In Microsoft Entra admin center, open **Entra ID → Agents → Agent blueprints → New agent blueprint (Preview)**. The wizard preselects the signed-in creator as the owner and sponsor of both the blueprint and its principal. Keep or edit those selections, then review and create. The wizard creates the blueprint and its principal. Copy its **Blueprint Application ID**. In Gamut, enter the verified tenant domain, directory sponsor and licensing country. [Microsoft Entra blueprint wizard](https://learn.microsoft.com/en-us/entra/agent-id/create-blueprint#use-the-microsoft-entra-admin-center) The blueprint authenticates to Microsoft using its federated managed identity, or a development secret for a local host. An authorized creator signs in once through the directory application's Web callback. Gamut renews this delegated grant separately from Teams catalog publishing. The preview creation and polling APIs require a signed-in creator, including on an already activated tenant. The sign-in requests `AgentIdUser.ReadWrite.IdentityParentedBy` to manage Agentic Users under the blueprint, `LicenseAssignment.Read.All` for seat availability, `AgentIdentityBlueprint.Read.All` to verify the blueprint, and `AgentIdentity.Read.All` to resolve per-agent identities. Attaching the Gamut avatar to the Agentic User also requires the directory application's optional `ProfilePhoto.ReadWrite.All` grant. Microsoft documents the creation API as beta. [Microsoft Agent Factory setup](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/agentic-identity/agent-factory/setup) · [Provision Agentic Users](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/agentic-identity/agent-factory/create-agentic-users)

For Teams replies, grant the blueprint principal the delegated **AgentData.ReadWrite** scope on Microsoft’s Messaging Bot API (resource app ID `5a807f24-c9de-44ee-a3a7-329e88a00ffc`). Configure an `enumeratedScopes` entry for that resource on the blueprint, listing `AgentData.ReadWrite` alone. The first operation grants the principal access. The second allows child identities to inherit this permission. [Microsoft Graph delegated permission grants](https://learn.microsoft.com/en-us/graph/api/oauth2permissiongrant-post) · [Enumerated blueprint scope inheritance](https://learn.microsoft.com/en-us/entra/agent-id/configure-inheritable-permissions-blueprints#add-enumerated-scopes-for-a-resource-app)

Saving generates one shared messaging endpoint and one app package. Open the blueprint link in Teams Developer Portal, select **URL**, paste the endpoint into **Notification endpoint URL**, and save. In Microsoft 365 admin center, upload the package, activate the factory and grant access to the intended creators. Each agent owner can then create an individual Agentic User from the integration page. In the Microsoft 365 Frontier program a provisioned user consumes a seat. Gamut checks the enrolled tenant and available seats when creating a new user.

Gamut persists the original UPN and asynchronous creation operation across retries. If the service stops between saving the request and receiving Microsoft’s acceptance, Gamut checks for the original UPN on each retry. An admin can search for that exact UPN in Microsoft 365 admin center under **Agents**. If the instance exists, allow provisioning to finish and retry in Gamut. If it is absent, use the UPN and operation ID in Gamut’s error to have Microsoft confirm whether creation is still pending before starting any separate recovery. It verifies the user's parent service principal and blueprint before routing messages. The directory sponsor, Microsoft manager and Gamut owner are tracked separately. Teams workload onboarding enables messaging for that identity. Gamut verifies the first reply independently. A disabled or deleted identity stops sending even if other agents under the same blueprint are active. [Microsoft Teams message routing](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/agentic-identity/agent-factory/route-messages)

**Read files shared in Teams** is off by default. An admin who enables it must also grant delegated Microsoft Graph `Files.Read.All` to the blueprint principal and add that scope to its enumerated inheritance. Each Agentic User can read files it already has access to. Gamut requests the scope only for an incoming document addressed to that agent, follows the Teams-supplied link, and uses a separate token for messaging. In a test tenant, `Files.Read` returned 403 for another person’s file even though OneDrive showed the agent could edit it. The same attachment downloaded with delegated `Files.Read.All`. Turning the setting off stops these requests. An Entra admin can revoke the grant and inheritance separately. [Microsoft Graph file permissions](https://learn.microsoft.com/en-us/graph/permissions-reference#filesreadall)

To rename or remove Agentic Users, assign Microsoft Graph’s `AgentIdUser.ReadWrite.IdentityParentedBy` application role directly to the blueprint principal. This optional grant belongs to the blueprint itself. Gamut uses its app-only token to manage its own child users. Removing a Factory integration soft-deletes its Agentic User. To retire the underlying Entra service principal as well, an administrator can use its object ID from the connection details. [Microsoft Graph Agentic User removal](https://learn.microsoft.com/en-us/graph/api/agentuser-delete) · [Microsoft Graph agent identity removal](https://learn.microsoft.com/en-us/graph/api/agentidentity-delete)

Switching the directory's provisioning mode applies to future creations. Existing identities continue to use their original provisioning mode and callback for lifecycle, updates and messaging.
