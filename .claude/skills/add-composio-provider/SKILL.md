---
description: Add a new Composio OAuth provider (toolkit) for connected accounts. Wires up the slug across providers list, proxy allowlist, scope map, scope descriptions, agent service discovery, system prompt, and downloads the icon.
---

# Add a Composio OAuth Provider

Adds support for a new connected-account service backed by Composio's managed OAuth (e.g. Google Slides, Notion, Linear). The provider's toolkit slug must be threaded through several files; missing any one will silently degrade behavior (no icon, blocked proxy requests, missing scope-consent text, agent can't discover it, etc.).

## Pre-flight: confirm Composio supports the provider

1. Check the Composio toolkit page exists, e.g. `https://docs.composio.dev/toolkits/<slug>`.
2. Confirm **"Composio Managed App Available? Yes"** — without managed auth we can't auto-create the auth config. If it's only available via custom OAuth, stop and ask the user how to proceed.
3. Note the canonical **toolkit slug** (lowercase, no spaces; usually no hyphen for Google services — `googleslides`, not `google-slides`). This slug is what gets passed to Composio's API and what we key everything off of.
4. Note the **API host(s)** the toolkit calls (e.g. `slides.googleapis.com`) — the proxy allowlist needs them or requests will 403.
5. Note the **OAuth scopes** the toolkit requests and brief end-user-facing descriptions. Source of truth: the provider's official scope reference docs.

## Files to update (all required)

The list below is exhaustive — every place where an existing peer toolkit (e.g. `googlecalendar`) appears, the new slug must appear too. Use it as a checklist.

### 1. `src/shared/lib/account-providers/service-catalog.ts`
Add an entry to `SUPPORTED_PROVIDERS` (the master list shown in the Connections settings UI and searched by the agent):
```ts
{
  slug: 'googleslides',
  displayName: 'Google Slides',
  icon: 'presentation',     // Lucide icon name; only a hint — actual rendering uses the SVG below
  description: 'Google presentations',
  category: 'Google Workspace', // an existing category, so the agent's category search finds it
  composioSlug: 'googleslides',
},
```

### 2. `src/shared/lib/composio/client.ts`
If the provider is Google or Microsoft, add the slug to `googleToolkits` / `microsoftToolkits` inside `getAccountDisplayName()` so the connected-account label resolves to the user's email instead of the generic provider name.

### 3. `src/shared/lib/proxy/allowed-hosts.ts`
Add the API host(s) to `TOOLKIT_ALLOWED_HOSTS`. The proxy rejects any host not in this list, so missing entries = all calls 403.
```ts
googleslides: ['slides.googleapis.com', 'www.googleapis.com'],
```

### 4. `src/shared/lib/proxy/allowed-hosts.test.ts`
Add the slug to the `expectedToolkits` array in the "has entries for all expected toolkits" test, so we don't silently drop providers from the allowlist.

### 5–6. Permission map: `scope-maps.ts`, `scope-metadata.ts`, `scope-map-probes.ts`
Follow the **`permission-maps`** skill (`.claude/skills/permission-maps/SKILL.md`). It researches the provider's scopes and endpoints, writes a spec, validates it against the real matcher, and assembles three entries:
- `src/shared/lib/proxy/scope-maps.ts` — method + path pattern → the keys that govern the call. The proxy uses it to decide which policy applies; the permissions editor lists its `allScopes`.
- `src/shared/lib/proxy/scope-metadata.ts` — a description and a `read` / `write` / `destructive` label for **every** key in `allScopes` (`scope-metadata.test.ts` enforces the 1:1 match).
- `src/shared/lib/proxy/scope-map-probes.ts` — requests the map must classify, run by `scope-map-probes.test.ts`.

Without a map the account works, but its permissions editor offers only an account-wide default, and CI's `npm run check:permission-maps` fails.

### 7. Agent discovery (no file)
The agent's `search_connection_options` tool reads `SUPPORTED_PROVIDERS` from the host, so the entry from step 1 (with its `category`) is all it needs. If the service also has a remote MCP server or an agent integration under a different slug, or one way in should be preferred over another, add it to `src/shared/lib/connection-catalog/service-definitions.ts`.

### 8. `agent-container/src/system-prompt.md`
Add the slug to the appropriate category in the "Supported services include" line in the Requesting Connected Accounts section. This is what the agent reads to know what's available without calling the search tool first.

### 9. `scripts/download-service-icons.ts`
Add the slug to `ALL_SLUGS`. If the Composio logos API serves the icon under a different name (test with `curl -sI https://logos.composio.dev/api/<name>`), also add a `SLUG_TO_API_NAME` mapping. Many Google services need hyphenation (`googlesheets` → `google-sheets`), but **not** all of them — `googleslides` works as-is.

### 10. Download the icon (manual, single-file)
Do **not** run the full `download-service-icons.ts` script — it re-fetches every icon and Composio routinely ships updated SVGs, producing dozens of unintended diffs. Instead fetch only the new one and apply the script's normalization manually:

```bash
# Try the bare slug first; if 404, try with hyphens (google-sheets style).
curl -s 'https://logos.composio.dev/api/<slug>' -o src/renderer/public/service-icons/<slug>.svg
```

Then strip `width="…"` and `height="…"` from the root `<svg>` tag (the script's `normalizeSvg` does this — needed so the icon scales with CSS). Quick verify:
```bash
head -1 src/renderer/public/service-icons/<slug>.svg
# should start with <svg viewBox="…"  (no width/height)
```

## Verify

```bash
npm run typecheck
cd agent-container && npx tsc --noEmit && cd ..
npx eslint 'src/shared/lib/composio/**/*.ts' 'src/shared/lib/proxy/**/*.ts' 'scripts/download-service-icons.ts'
npx vitest run src/shared/lib/proxy/
```

The proxy test suite includes the structural contract tests on `SCOPE_METADATA` ↔ `SCOPE_MAPS`, the probe tests, and the toolkit-allowlist coverage check — they fail loudly if any of steps 4 / 5 / 6 are out of sync.

## Sanity checklist

Before reporting done, confirm `git status` shows:
- 10 modified `.ts` / `.tsx` / `.md` files (steps 1–9, with steps 5–6 touching three files)
- 1 new `.svg` file under `src/renderer/public/service-icons/`
- **no other SVGs touched** — if you see them, you accidentally ran the full icon-download script; `git restore src/renderer/public/service-icons/` and redo step 10 manually.
