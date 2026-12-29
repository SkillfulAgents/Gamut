# Native mobile push

Gamut uses a single relay for iOS and Android. The server's existing `push.apnsEnabled` and `push.apnsRelayUrl` settings control both. Leave them at the defaults for the managed relay. No Google credentials go into a workspace, including self-hosted deployments.

## Rollout

Deploy [the shared relay](https://github.com/SkillfulAgents/iOS-App/pull/515) and configure its Firebase sender before enabling Android clients. Check `GET /capabilities/android` on the relay. Only HTTP 204 signals readiness. Older, disabled and unconfigured relays leave registration unavailable, so Android continues to poll. Validate the Firebase send permission with a release phone. A successful OAuth exchange alone cannot prove it.

## Client contract

- With a paired mobile session, register at `POST /api/push/devices`. Send `platform` set to `android`, an opaque case-sensitive `token` and a random per-pairing `workspaceTag`. Use only letters, digits, underscores, periods, colons and hyphens for the tag (1–128 characters). The Android field contains the [Firebase installation ID](https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids) returned by `onRegistered`. The Android relay targets `message.fid` from the first release. Keep this identifier confidential and leave it opaque throughout storage and routing.
- Only switch from polling to push alerts after a 200 response with `success` true and `platform` set to `android`. Refresh on rotation, launch and periodic sync. Fall back to polling after any failure. Older Gamut versions reject FCM registration.
- Unregister with `DELETE /api/push/devices/:token` and the exact URL-encoded token. Device family revocation removes the registration. Keep request paths containing tokens out of logs. Apple clients retain the existing case-insensitive hex token format and response.
- The shared relay channel gates on workspace membership, audience and notification preferences. The last sender claims visible alerts and every eligible device receives mentions. A silent refresh carries `workspaceId` (the tag), `agentSlug`, `sessionId` and `type`. A visible alert also has `notificationId` and may include `reviewId` for a pending review.
- Treat a push only as a hint. Validate the pairing and user, then read the actual notice and any review state from the authenticated workspace before presenting actions. Push data never authorizes a decision or supplies a destination URL.

The database already stores the device platform. To keep existing deployments compatible, table, setting and channel identifiers retain their original names.

## Direct replies

Clients can use the existing conversation message endpoint with `notificationReply: true` and a UUID `requestId` unique to the reply. Gamut checks the agent and session as usual. The actor rejects the reply with 409 if a question or review is pending, including one that arrives during connection. Ordinary chat messages keep their existing interruption behavior.

A replay of an accepted reply returns the original message UUID and queue status. In-flight, uncertain and conflicting replays receive 409. Open the conversation to inspect that state. Keep the local attempt recorded even when the response goes missing, since older hosts ignore these optional fields and a local server may restart. See [AppState](app-state.md#notification-replies) for the claim lifetime.
