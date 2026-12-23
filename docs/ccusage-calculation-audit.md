# CCUsage calculation regression audit and fixes

## Platform follow-up on 2026-12-23

The Usage screen has two sources. **Gamut Platform credits** comes from the connected member's `GET /v1/billing` snapshot, including charges for services. It refreshes on opening Usage, on returning to the window, every minute while visible, and on manual refresh. A stale fallback or failed refresh cannot establish available credit. A team plan shares its allowance across members. Organization credits are a separate pool. Subtracting the balance from the starting allowance shows allowance consumed only when the two are comparable.

**Estimated model cost** covers saved agent sessions in the selected calendar days, including today. Date, agent, and model filters affect only this estimate. It uses the global price list and any explicit user overrides. SDK `costUSD` values can be zero or based on another model's rates. The app recomputes estimates from the counters. Unreadable data and unknown prices are flagged, and unpriced tokens remain visible.

### Reproducing the GPT discrepancy

A synthetic Platform `gpt-6-luna` request and an SDK replay produced the following usage fields in the saved transcript. The aggregate came through even though the SDK filled both duration buckets with zeros.

```json
{
  "input_tokens": 3,
  "output_tokens": 32,
  "cache_creation_input_tokens": 293027,
  "cache_read_input_tokens": 0,
  "cache_creation": {
    "ephemeral_5m_input_tokens": 0,
    "ephemeral_1h_input_tokens": 0
  }
}
```

The old loader counted three prompt tokens and estimated $0.00001630. The proxy counts 293,030 prompt tokens. Above 272,000, the higher rates apply to the entire request. The expected charge is `(3 × 0.20 + 293027 × 0.25 + 32 × 0.75) / 1000000 = $0.07328135`. The session and daily estimates now both give that amount. Reopening Usage recalculates retained logs without rewriting them.

### Accounting rules

- [ccusage v20.1.4's Claude parser](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/adapters/claude/src/usage_wire.rs) treats the flat cache-write count as authoritative, including an explicit zero. Cap the 1h share at that total and price the remainder at the ordinary write rate. Only sum the duration buckets for the total when the aggregate is absent. This supersedes row 4 of the August audit.
- Claude uses [Anthropic's cache-write rates](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching) on every connection, including Platform. Five-minute writes keep the ordinary write price (1.25× input for current Platform models). One-hour writes cost 2× the applicable input price, including historical rates and long-context tiers. Explicit user overrides take precedence. No provider or per-message pricing metadata is needed.
- Use [complete main iteration splits](https://github.com/ccusage/ccusage/commit/f82d1e9c) when the parent only describes the first iteration. Count advisor calls separately. [Compaction replays](https://github.com/ccusage/ccusage/commit/d1450843) with zeroed counters and stale main iterations contribute no advisor charges. For streamed copies of one request, keep the fullest token counts, served speed, and maximum cumulative search count.
- Recover [nested subagent responses](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/adapters/claude/src/daily/record.rs) from older SDK progress events. Use their own timestamps and request IDs to match the direct subagent transcript. A replay of the parent cannot increase its charge.
- The proxy's `computeCost` sums fresh input, cache reads, and writes to select the tier. GPT triggers **above** 272,000, Grok **at or above** 200,000. Haiku 5.5 and Muse Ember have their own thresholds. Speed scales the token charge. Hosted searches use `server_tool_use.web_search_requests` once per response at $0.01 for Claude and GPT and $0.005 for Grok. Tool names, fetches, and result blocks alone do not establish a charge.
- Use the Platform rate table. In particular, bare GPT-5.6 and Sol differ, Muse Spark and Contributor have different read rates, and GLM and Kimi bare Platform IDs can differ from qualified OpenRouter IDs. Gemini Argon and Carbon, DeepSeek Flash, GLM Flash, Sonnet 5.5, GPT-5.6 variants, and Opus 4.7 fast have dated rates. Cutoffs approximate rollout using the production deploy step when available, or the pricing commit for the retired Opus tier.

### What changed after comparing CCUsage

The app writes Claude Messages JSONL for every Platform vendor. The relevant reference is the [Claude adapter in CCUsage 20.1.4](https://github.com/ccusage/ccusage/tree/v20.1.4/rust/adapters/claude/src) and [shared pricing code](https://github.com/ccusage/ccusage/tree/v20.1.4/rust/crates/ccusage-core/src/pricing). Codex, Gemini CLI and other clients have different on-disk formats. Gamut does not read those formats. The 25 commits from the release through [6046651](https://github.com/ccusage/ccusage/compare/v20.1.4...604665151c24143c16f0905899d3428fd97ddd6a) left the Claude adapter unchanged. They included pricing data refreshes, changes to the download path and [newer GPT fast multipliers](https://github.com/ccusage/ccusage/commit/16b2dad6653b4fab816d26e21c86488a34c3e502).

| Area | Rule used by the app | Regression coverage |
|---|---|---|
| [Request identity](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/adapters/claude/src/dedupe.rs) | Match a message and its explicit request across sessions. With no request ID, require the same session and either the same timestamp or a linked response. A parent wins over a sidechain replay. Prefer total tokens, speed, actual duration detail, then the presence of a recorded cost. Never choose a winner by its dollar amount. | [Identity, order and ownership](../src/shared/lib/services/usage-service.ccusage-identity.test.ts) |
| [Response links](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/adapters/claude/src/daily/response_chain.rs) | Follow the UUID chain through system records and results of that response's tools. A new prompt, a foreign tool result, different input, writes or reads breaks the chain. Skip rows stamped as copied by a fork. Use host provenance to recognize copied subagent files. | Direct, parallel and foreign tools, escaped fields, linkless rows, copied requests and six orders of a colliding replay |
| [Date windows](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/adapters/claude/src/paths.rs) | A stale modification time needs corroboration from record timestamps. Allow a day's margin, look past undated trailers, group transcripts using path and recorded session IDs and reconcile copies before applying the local calendar cutoff. | [Restores, renamed files, read failures, grouping, midnight and byte boundaries](../src/shared/lib/services/usage-service.ccusage-window.test.ts) |
| [Advisor calls](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/adapters/claude/src/advisor.rs) | Price advisors independently. Retain valid siblings when one is invalid. A partial main-model breakdown falls back to the parent. A malformed split cannot hide evidence of compaction. | [Nested responses, split precedence, null counters, overflow and compaction](../src/shared/lib/services/usage-service.ccusage-iterations.test.ts) |
| [Claude context pricing](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/crates/ccusage-core/src/pricing/tests/long_context.rs) | Sonnet 4 and 4.5 use whole-request pricing above 200,000 prompt tokens. For Opus and Sonnet 4.6 the premium ended with [1M context general availability](https://claude.com/resources/articles/1m-context-ga). Like CCUsage we use 2026-03-13 00:00 UTC and exempt fast Opus 4.6 during the beta. | [Historical prices, tiers and both sides of the cutoff](../src/shared/lib/services/usage-service.ccusage-regressions.test.ts) |
| [Model names](https://github.com/ccusage/ccusage/blob/v20.1.4/rust/crates/ccusage-core/src/pricing/keys.rs) | Try the exact name first. Resolve known provider, revision, case, context-window and effort variants. Keep product differences such as Mini, Contributor and Pro, and distinguish 6.1 from 6.10. An unknown price is flagged. | [Aliases and rejected matches](../src/shared/lib/llm-provider/model-pricing-ids.test.ts) |

### Why a price can differ from CCUsage

- **Price source.** The app computes an estimate using explicit overrides, the historical schedule and the Platform or provider rate card. The tests use CCUsage's offline calculation mode. The CLI's default recorded-cost mode, configured aliases, live pricing downloads and unverified fuzzy estimates are outside that comparison. Bedrock regional rates can differ from the app's shared API-equivalent rate. An unrecognized release stays visibly unpriced.
- **Platform rates.** Some CLI prices for GPT-5.6 Sol, GLM, DeepSeek, Muse and Kimi differ from the proxy, and its bundled snapshot lacks a price for some Claude names. The app uses the proxy's served speed, including flex, and hosted search prices. Models with one cache-write price use it for both durations unless an explicit rate applies.
- **Fast names.** Eighteen verified `-fast` deployments have all four base token prices equal to the corresponding fast prices. A separate speed flag cannot multiply that charge again. For an Opus 4.8 fast deployment with the flag also set, v20.1.4 computed $0.009089 for a synthetic request whose single fast charge was $0.0045445. The test pins both amounts. The same suffix on another vendor can describe a separate product.
- **Replay collisions.** A replay cannot merge two distinct main request IDs. On a three-row synthetic example, v20.1.4 counted 126 tokens in one ordering and 251 in the other five. The app counts 251 in all six. For legacy translations missing session and UUID metadata the app also reconciles a partial and final snapshot if only one explicit request fits the prompt.
- **Wire compatibility.** The app accepts nullable Messages delta counters, omitted zero counters, and a separately recorded advisor model in old logs. Only assistant progress envelopes qualify as nested usage. It preserves a known serving speed, duration split and cumulative search count from an earlier copy when the final copy omits them. Invalid counters beyond JavaScript's safe integer range produce an incomplete report. Missing models appear in an explicit unknown group.

### Checking parity

The test-only dependency is pinned to [CCUsage 20.1.3](https://github.com/ccusage/ccusage/releases/tag/v20.1.3). On December 23 this was the newest release beyond the repo's seven-day npm cooldown. The same tests ran with the [20.1.4](https://github.com/ccusage/ccusage/releases/tag/v20.1.4) native executable. On the padded GPT example above, 20.1.3 reproduces the 35-token undercount. Version 20.1.4 and the app both count 293,062 tokens. The app's expected amounts are independent of the CLI version.

The production loader continues to stream agent files through the workspace file API. To run the offline comparisons, install the dev dependencies including the optional native package for the test host. The second command accepts an absolute path to an existing 20.1.4 native binary. Neither command requires model credentials or a pricing download.

```sh
node --import tsx scripts/compare-usage.ts
CCUSAGE_REFERENCE_BIN=/absolute/path/to/ccusage node --import tsx scripts/compare-usage.ts
```

The [fixture comparison](../src/shared/lib/services/usage-service.test.ts) checks all four token counts per day and model across 13 directories and 23 daily reports. Five different dollar amounts have exact expectations for both implementations. Daily totals include those differences. Two sanitized fixtures now express the repeated content blocks using synthetic parent links. The original unlinked forms are also tested against the binary.

The [model matrix](../src/shared/lib/services/usage-service.platform-pricing.test.ts) checks the 72 bundled names independently in five token categories. Of 360 prices, 277 match the 20.1.4 offline snapshot and 83 differ across 34 model IDs. The test pins these differences. It also compares CCUsage's standard and fast calculation for all 53 proxy models at three sizes around their thresholds. The app tests verify **2,211 combinations** in both daily and session reports, covering boundary composition, serving speeds, searches and 12 historical rate changes.

Run this against a Platform checkout when updating either catalog. It compares the four shared token rates, whole-request tiers, inclusive boundaries and served multipliers. For Claude, it checks the app's 2× rate independently and compares any explicit one-hour rates in the proxy table. It reports missing one-hour prices separately and exits nonzero on a mismatch.

```sh
node --import tsx scripts/check-platform-pricing.ts ../platform/apps/proxy/src/model-pricing.json
npx vitest run src/shared/lib/services/usage-service src/shared/lib/llm-provider/model-pricing \
  src/api/routes/usage.test.ts src/renderer/components/settings/usage-tab.test.tsx
```

### Verifying Platform billing

The December check covered all 53 proxy rate cards, including the 45 models in the picker. Twenty successful calls to the live Platform API used synthetic prompts across 13 model IDs from Claude, GPT, Gemini, Meta Muse, Grok, GLM, Kimi, MiniMax and DeepSeek. The [sample tests](../src/shared/lib/services/usage-service.platform-pricing.test.ts) preserve only the numeric counters, model, served speed and expected price. They exercise the daily and session reports offline.

We replayed those counters and 783 generated boundary cases against Platform proxy revision `eb990870` locally. We calculated inference with `computeCost`, priced reported searches with `hostedWebSearchUsage`, then converted each charge into a billing event. We compared the sum of the credit amounts in dollars before display rounding. **802 of 803 comparisons matched** (19 of 20 live samples and all 783 generated cases). Nine of ten SDK transcript replays matched. The same Haiku request accounts for both exceptions.

**One-hour cache writes on Claude** are tracked separately in SUP-2145. The Platform calculator currently applies the five-minute rate to every write. For Haiku 5.5 with 22 fresh input tokens, 4 output tokens and 6,850 one-hour writes, it returns $0.00086045. At 2× input for those writes, both direct and Platform sessions estimate $0.00137420. The difference is $0.00051375.

For all 20 live responses, Platform calculated $0.172117005 for inference plus $0.02 for three searches, or $0.192117005 total. The app estimate was $0.192630755. No replay events were submitted and no settled invoice was reconciled.

A local mock app read 1,000 repetitions of all 20 responses with two copies of each, for 40,000 rows and 20,000 distinct requests. The session and dashboard APIs agreed on 364,940,000 tokens and $192.630755 across the 1, 7, 14, 30 and 90 day views. Chromium displayed $192.63. The proxy calculation gave $192.117005. The $0.51375 difference equals 1,000 times the one-hour write difference above. This test made no additional model requests.

### Checking Usage scan costs

Run `npm run test:perf -- perf/usage.perf.ts` to measure the Usage API on five local agents with 260 files and 10 ms of simulated latency per storage operation. The [benchmark](../perf/usage.perf.ts) gives an old file a recent billable request. It checks the amount on every load, including after another request is appended. The first visit opened 260 files. Refreshing opened zero and read zero bytes. After the append the API opened one file and read 14,916 bytes. All three visits listed five directories and checked 260 file versions.

The [scanner](../src/shared/lib/services/usage-transcript-files.ts) gets the session ID during the existing read of a recent file. An unfamiliar old file still needs a timestamp check because restores can preserve the old modification time. Small files fit in a single read. Larger files start with a 16 KiB tail and may need a header to resolve renamed sessions. Long or undated records and ambiguous groups can require a full read. The one-session menu still streams its own transcripts on demand.

Each agent keeps up to 16,384 file summaries and 8,192 unpriced request rows in memory. The [cache tests](../src/shared/lib/services/usage-service.cache.test.ts) cover replacements with unchanged size and modification time, growing files, changing prices and regrouping copies. Reuse requires the same settled filesystem change time or object version along with matching metadata. A restart, missing version information, a recent write or a limit can require more reads. A damaged file is retried independently. Each load applies current prices, fork ownership, duplicate resolution and the requested dates. There is no new work on agent turns or on credit refreshes.

Median loader time in milliseconds over nine alternating runs with the same local synthetic logs, after two warmups per variant. Main is the PR base `e1485cf5f` and the previous PR is `bc66f181f`. Each file has 12 requests and is about 129 KiB. The first scan uses a new agent cache. The last column changes one recent file's version. Every run verified the token totals.

| Recent / total | Main | Previous PR | First scan | Unchanged | One change |
|---|---:|---:|---:|---:|---:|
| 500 / 500 | 42.78 | 55.94 | 58.78 | 7.48 | 7.68 |
| 50 / 500 | 9.16 | 29.80 | 25.81 | 5.87 | 6.05 |
| 0 / 500 | 5.49 | 24.75 | 17.53 | 5.78 | — |
| 200 / 2,000 | 37.75 | 117.71 | 101.90 | 24.35 | 24.70 |
| 0 / 2,000 | 21.83 | 95.61 | 69.00 | 23.00 | — |

For 50 recent files out of 500 the first scan read 20.35 MiB, down from 44.57 MiB on the previous PR. Main read 6.29 MiB and could miss restored usage. The unchanged scan read zero bytes and a single changed file required 0.13 MiB. These times measure the loader on a Mac with warm local storage and stubbed settings. They exclude the network, database and renderer.

Clearing the cache after those 500-file scans released about 0.42 MiB of JavaScript heap per agent for the mixed history, 2.90 MiB for all recent files and 0.12 MiB for all old files. These are medians of three trials with four agents each, using forced garbage collection before and after clearing the entries. Heap use varies with the number and length of request and session IDs.

### Limits of reconciliation

The proxy exposes a current credit snapshot to this app. It does not expose a per-day ledger under the same credential. Deleted sessions, interrupted requests that the proxy estimates, separate services, adjustments, account switches, and historical pricing changes can all cause differences.

Some model IDs are shared by Platform, subscriptions and direct APIs. Old transcripts lack a reliable provider identifier. The same Claude one-hour rate applies across all dates, so estimates can exceed Platform charges for requests billed at the five-minute rate. The estimate also uses the complete prompt and reported hosted searches for older rows. Platform started including writes in tier selection and billing hosted searches on October 13, 2026. Applying those rules to earlier Platform rows can overestimate their charge. Using the session's current connection to infer its earlier provider would reprice unrelated turns when someone switches accounts.

A breakdown that reconciles to the cent would need server-side billed amounts scoped to the acting member and billing period, including services and adjustments. Scaling a filtered chart to match a balance would misattribute the difference.

## Original August 2026 audit

The rest of this document records the findings as of August 20–21, 2026. Its expected amounts refer to the August versions of both implementations. The December sections supersede its findings on cache precedence, marginal context pricing, recorded costs, duplicate selection, progress events, date pruning and hosted searches.

### Scope and method

In August, the dependency declaration was `ccusage@^15.2.0` and the lockfile resolved 15.2.0. Commit `aa6c487a` called `ccusage/data-loader` directly. Commit `4f8b575c` replaced that production path with the streaming loader after usage tracking ran out of memory. The tests at the time still used 15.2.0 and allowed the app to report higher outputs and costs, which concealed some regressions.

This audit reviewed CCUsage releases and calculation changes from [v15.2.0](https://github.com/ccusage/ccusage/releases/tag/v15.2.0) through [v20.0.20](https://github.com/ccusage/ccusage/releases/tag/v20.0.20), then mapped the upstream parser, aggregation, deduplication, and pricing tests onto `src/shared/lib/services/usage-service.ts`.

Verification used three layers:

1. The existing local usage suite passed before adding regressions: 102/102 tests.
2. Upstream fixtures and assertions were ported into `usage-service.ccusage-regressions.test.ts` and run against the local implementation.
3. The structural fixtures were also checked against the native CCUsage v20.0.20 binary where useful. Its outputs agreed with the upstream tests and exposed the same local deltas.

Before the fixes, all 12 original ported regressions failed. Implementation review reproduced three additional calculation defects and expanded the file to 31 orderings, boundaries, and hardening scenarios. All 31 now pass while the original 102-test usage suite remains green.

### Verified and fixed regressions

The “local result” column records the pre-fix behavior that was reproduced in this app; it is retained as evidence of the original failure.

| # | Bug | First upstream release | Pre-fix local result | Expected result | Primary local cause |
|---|---|---|---|---|---|
| 1 | A later snapshot can have equal output but more input/cache usage | [v19.0.0](https://github.com/ccusage/ccusage/releases/tag/v19.0.0), [PR #984](https://github.com/ccusage/ccusage/pull/984) | 101 tokens, $0.01 | 1,101 tokens, $0.02 | Duplicate replacement compares only `outputTokens`, not total usage. |
| 2 | Distinct non-sidechain requests that reuse a message ID are collapsed | [v19.0.0](https://github.com/ccusage/ccusage/releases/tag/v19.0.0), [PRs #984](https://github.com/ccusage/ccusage/pull/984) / [#985](https://github.com/ccusage/ccusage/pull/985) | 26 tokens, $0.02 | 41 tokens, $0.03 | The key is globally just `message.id`; upstream normally uses `(message.id, requestId)`. |
| 3 | `/btw` sidechain replay wins when it is read first | [v20.0.5](https://github.com/ccusage/ccusage/releases/tag/v20.0.5), [issue #913](https://github.com/ccusage/ccusage/issues/913), [fix](https://github.com/ccusage/ccusage/commit/cb26b5c99de82c142292a34ffd089b9f7fbf7073) | 50,010 tokens, $0.01515 | 30 tokens, $0.000156 | `isSidechain` and `requestId` are ignored, so an equal-output parent cannot replace the replay. |
| 4 | Nested cache durations are ignored; 1h writes use the 5m rate | [v20.0.8](https://github.com/ccusage/ccusage/releases/tag/v20.0.8), [PR #1221](https://github.com/ccusage/ccusage/pull/1221), [issue #899](https://github.com/ccusage/ccusage/issues/899) | 1,029 tokens, $0.00375525 | 60 tokens, $0.0001665 | Only flat `cache_creation_input_tokens` and one cache-write rate exist. The upstream sentinel fixture requires nested `10` 5m + `20` 1h to override flat `999`. |
| 5 | Advisor-model iterations are omitted | [v20.0.17](https://github.com/ccusage/ccusage/releases/tag/v20.0.17), [PR #1423](https://github.com/ccusage/ccusage/pull/1423), [issue #1115](https://github.com/ccusage/ccusage/issues/1115) | input 2, output 491, one model, $1.23 | input 159,421, output 8,296, two models, $4.20666 | `usage.iterations[]` is never expanded into separately priced advisor rows. |
| 6 | Historical Opus 4.6 fast mode is billed at standard speed | [v18.0.10](https://github.com/ccusage/ccusage/releases/tag/v18.0.10), [PR #886](https://github.com/ccusage/ccusage/pull/886) | $0.0175 | $0.105 | `usage.speed` is parsed, but the Opus 4.6 6x multiplier is absent. This affects imported/legacy fast rows, not ordinary current model choices. |
| 7 | Historical Claude 1M-context rates are absent | [v17.0.0](https://github.com/ccusage/ccusage/releases/tag/v17.0.0), [PR #651](https://github.com/ccusage/ccusage/pull/651), [issue #568](https://github.com/ccusage/ccusage/issues/568) | $5.85 | $6.915 | The historical Sonnet 4 rate card has no marginal `*_above_200k` rates. Current Sonnet 4.6's full 1M window at flat rates is a separate, correctly flat case. |
| 8 | Cache writes do not select the whole-request long-context tier | [v20.0.20](https://github.com/ccusage/ccusage/releases/tag/v20.0.20), after semantics in [v20.0.15](https://github.com/ccusage/ccusage/releases/tag/v20.0.15); [PR #1541](https://github.com/ccusage/ccusage/pull/1541) | $0.408 | $0.816 using the app's own configured base/high Grok rates | The threshold sums fresh input + cache reads, but omits cache writes. |
| 9 | Provider-prefixed Claude catalog IDs lose the canonical cache-write ratio | [v17.1.7](https://github.com/ccusage/ccusage/releases/tag/v17.1.7), [PR #743](https://github.com/ccusage/ccusage/pull/743) class | Bedrock Sonnet 4.6: $3.00 per 1M cache writes | $3.75 | Catalog construction looks up static metadata by the prefixed ID, misses, then defaults cache creation to 1x input instead of 1.25x. |
| 10 | GLM cache creation is billed like fresh input instead of free | [v20.0.8](https://github.com/ccusage/ccusage/releases/tag/v20.0.8), [PR #1235](https://github.com/ccusage/ccusage/pull/1235) | OpenRouter GLM 5.2: $1.20 per 1M cache writes | $0 | The catalog schema cannot express cache rates and the generic fallback uses the input rate. CCUsage v20.0.20 prices fresh input for this model, confirming that zero cache cost is not an unknown-model fallback. |
| 11 | Sonnet 5 is billed at a cancelled future price | Current [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) | The table and catalog switch from $2/$10 to $3/$15 on 2026-09-01 | $2/$10 permanently, with $2.50/$4/$0.20 cache-write/read rates | The initial fix encoded the launch-time increase, but Anthropic subsequently made the introductory rates standard and cancelled the increase. |
| 12 | Opus 5 base rates contain its fast-mode price | Current [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) | 1M input + 1M output costs $60 | $30 | The table stores $10/$50 as base, then applies another 2x for fast; official base is $5/$25 and fast is $10/$50. |
| 13 | Equal-token duplicates can retain a lower recorded cost | [v19.0.0](https://github.com/ccusage/ccusage/releases/tag/v19.0.0), [PR #984](https://github.com/ccusage/ccusage/pull/984) | Two otherwise identical snapshots costing $0.01 then $0.02 retain $0.01 | $0.02 | The local duplicate selector had no cost tie-break after comparing token totals. |
| 14 | Invalid or unrepresentable token values are accepted | Current [v20.0.20](https://github.com/ccusage/ccusage/releases/tag/v20.0.20) parser behavior, plus JavaScript integer safety | `input_tokens: -100` produces -100 tokens and -$0.0003 | Skip negative/fractional usage; reject JavaScript-unsafe integers locally; mark the result incomplete | The parser checked only for finite numbers rather than non-negative safe integers. |
| 15 | A process spanning a scheduled price cutoff can keep the old catalog rate | Independent local integration bug | A post-cutoff row remains on the pre-cutoff rate until app restart | The new scheduled rate applies immediately at the cutoff | Built-in catalog pricing is evaluated at module import, then a later `Date.now()` comparison can mistake that frozen card for a user override and drop the schedule. This remains covered with a synthetic schedule now that Sonnet 5 has no cutoff. |

Rows 1-10 and 13-14 are mapped to released/current CCUsage behavior. Rows 11-12 are independent pricing drift discovered by comparing the app, CCUsage v20.0.20, and Anthropic's current pricing. Row 11 was updated again on 2026-08-21 after Anthropic explicitly cancelled Sonnet 5's scheduled increase. Row 15 is a local lifecycle bug exposed while integrating effective-dated pricing.

Pricing-only failures matter when the transcript does not contain an authoritative `costUSD`, or when the loader deliberately recomputes a speed tier. Token parsing and deduplication failures affect displayed token totals regardless and can also select or omit recorded costs.

The implementation fixes these at their respective layers:

- Transcript parsing now recognizes nested 5m/1h cache buckets and advisor iterations.
- Deduplication is request- and sidechain-aware, applies CCUsage's token/cost/speed richness ordering, and reconciles request-less fallbacks deterministically without collapsing distinct normal requests.
- Pricing handles duration-specific cache writes, marginal and whole-request context tiers, speed multipliers, effective-dated rates, provider-prefixed canonical metadata, and explicit zero cache rates.
- The built-in pricing table now contains the verified historical/current Claude and GLM corrections.
- Catalog price edits preserve cache metadata, and the pricing refresh script merges flat updates without deleting hand-maintained tiers, schedules, or non-Claude models.

### Release trail for calculation-relevant changes

- v17.0.0: marginal long-context rate fields for historical Claude 1M-context usage (#651).
- v17.1.7: retain and price provider-prefixed Bedrock Claude IDs (#743).
- v18.0.10: parse Claude fast mode and apply the model-specific multiplier (#886).
- v19.0.0: choose the richest duplicate snapshot and support missing request IDs (#984/#985).
- v20.0.5: suppress sidechain replays and normalize newer Claude/OpenRouter aliases (#1155/#1154).
- v20.0.6: Opus 4.8 rates and numeric-version boundary behavior (#1182).
- v20.0.8: duration-specific cache writes and free GLM cache creation (#1221/#1235).
- v20.0.15: explicit long-context thresholds become whole-request tier switches (#1414).
- v20.0.17: count advisor-model iterations (#1423).
- v20.0.20: include all fresh, cached-read, and cached-write prompt tokens in tier selection (#1541).

### Coverage that already existed before this fix

- The original “first duplicate wins” undercount from #984 was partly fixed: local code already kept a later snapshot when `output_tokens` grew.
- Missing-`requestId` deduplication from #985 already passed because local code had a message-only fallback.
- Local-time daily grouping is already implemented.
- OpenRouter dotted Claude IDs and current Bedrock version/geography aliases are normalized locally. Synthetic Opus 4.7 variants match v20.0.20, and `4.70` remains unpriced rather than incorrectly falling back to `4.7`.
- Opus 4.8 base/cache rates and its 2x fast multiplier are present.
- Explicit whole-request cliffs for GPT/Grok already repriced all token buckets; the fix completes their threshold composition with cache writes.

### Not applicable or outside the calculation layer

- CLI rendering, terminal width/color, statusline, sorting, JSON formatting, live-mode refresh, and report-label changes do not alter session totals.
- File discovery changes for other adapters (Codex, Amp, OpenCode, Gemini, etc.) are outside this Claude-shaped JSONL loader. Their provider-specific token schemas should not be ported blindly.
- The v20.0.0 nested `progress` versus direct-subagent equal-cost tie does not reach the local dedupe path: local code ignores the nested progress shape and counts the direct subagent row. A missing direct copy remains a separate parser-coverage risk.
- The v19.0.3 `gpt-5.4-mini` fuzzy-match fix differs locally, but that ID is absent from every shipped catalog. Local behavior is zero cost plus `priceMissing`, so this is a low-reach unsupported-model gap rather than the upstream overcharge.
- CCUsage issue #866 concerns unreliable placeholder counts emitted by Claude Code itself, not a calculation fix.
- Daily timezone attribution affects which day owns a cost, not the session's total cost.

### Remaining risks at the time of the August audit

- Recorded `costUSD` is computed by the separate platform proxy, whose `apps/proxy/src/model-pricing.json` and `computeCost` must be kept in sync with this fallback table. As of 2026-08-21, platform `main` already has Opus 5's corrected $5/$25 base and 2x fast rates, but still prices Sonnet 5 at the cancelled $3/$15 rate; that requires a cross-repository follow-up. Historical Opus 4.6/4.7 fast rows in local transcripts should not be copied blindly into live-serving tiers.
- Rows without `costUSD` are priced through the currently selected global provider and its current user catalog. Changing providers or catalog overrides can therefore reprice historical bare-model rows.
- The `since` optimization first filters whole files by mtime. A restored/copied JSONL file with an old mtime but recent row timestamps can be missed. This is file discovery, not calculation.
- Both implementations currently ignore `inference_geo` and `server_tool_use` charges. These are shared blind spots rather than regressions fixed upstream.

The checked-in JSONL fixtures already contain `cache_creation`, `iterations`, `speed`, `service_tier`, `inference_geo`, and `server_tool_use`, so these are live transcript fields. Existing fixtures happen to have only ordinary iterations and zero 1h cache writes, which explains why the prior parity tests remained green.

### August reproduction commands

Full usage-service verification:

```sh
npx vitest run src/shared/lib/services/usage-service.test.ts \
  src/shared/lib/services/usage-service.ccusage-regressions.test.ts
```

Result after fixes: 133 passed.

Focused CCUsage regressions:

```sh
npx vitest run src/shared/lib/services/usage-service.ccusage-regressions.test.ts
```

Pre-fix result: 12 original failures. Final expanded result: 31 passed.
