# Release feature checks

Feature checks for a running host with a real agent runtime and a real model. A release runs them before it reaches users. They drive the UI through the shared page objects in `e2e/pages`, so a UI change that updates a page object keeps these checks working too.

- `chat.spec.ts`: create an agent and chat; run Bash; read a file the agent wrote through the files API; queue a message while a turn runs; interrupt a turn; put the agent to sleep, then resume the same session.
- `upgrade.spec.ts`: sessions created under the previous version on this host stay indexed and resume on this version. It uses one long-lived agent on the host (the fixture agent).

The `release-features` job in `test.yml` runs `chat.spec.ts` on every pull request, against a dev server with a real model (Haiku, the cheapest). The upgrade check needs a host that ran an older version, so only the release canary runs it.

## Run against a local server

You need what the root README's local development needs: Node.js 22.12 or later, Docker or Podman for the agent containers, and an Anthropic API key.

```bash
npm ci
npx playwright install chromium
ANTHROPIC_API_KEY=sk-ant-... npm run dev   # web app and API on http://localhost:47891
```

In a second terminal:

```bash
E2E_BASE_URL=http://localhost:47891 \
E2E_ALLOW_LEGACY_BOOTSTRAP=1 \
npm run test:live:release-features
```

The dev server reads the key from its environment, not from `.env.local`. A local server has no sign-in, so `E2E_STORAGE_STATE` stays unset. The first run creates the fixture agent and only seeds its snapshot; the upgrade check runs from the second run on.

## Run against a hosted org

```bash
E2E_BASE_URL=https://<host> \
E2E_STORAGE_STATE=/path/to/storage-state.json \
npm run test:live:release-features
```

| Variable | Required | Purpose |
| --- | --- | --- |
| `E2E_BASE_URL` | Yes | The host to check |
| `E2E_STORAGE_STATE` | No | Playwright storage state of a signed-in member (`browserContext.storageState()`); leave it unset for a host without sign-in |
| `E2E_EXPECT_APP_VERSION` | No | Fail unless `GET /api/runtime-status` reports this version |
| `E2E_LEGACY_AGENT_NAME` | No | Name of the fixture agent (default `Canary Legacy (do not delete)`) |
| `E2E_ALLOW_LEGACY_BOOTSTRAP` | No | `1` creates the fixture agent when it is missing; without it a missing fixture fails the run |

`chat.spec.ts` deletes the agent it creates. `upgrade.spec.ts` never deletes the fixture agent: each run adds a session to it and leaves the agent asleep for the next version.
