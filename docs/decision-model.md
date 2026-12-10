# Decision model

A decision model answers typed questions about some text with probabilities, not generated text. It is much faster and cheaper than an LLM call, so the app uses it for small judgments that run often. The code is in `src/shared/lib/decision/`.

## Asking

A request (`DecisionRequest`) has a `state` (text, or a JSON value) and named `questions`. Ask every question about one state in one request. Images are not supported yet.

| Type | Asks | Answer |
|---|---|---|
| `yesno` | whether something is true | `probability` of yes, 0 to 1 |
| `choice` | which of the named `options` fits | `choice`, `confidence`, a probability per option |
| `score` | where it sits on ordered `levels`, lowest first | `score` (the expected level, counted from 0), `confidence`, a probability per level |

Any answer can be `refused`. A refused answer is not probability 0: treat it as no answer.

There are two ways to call:

- **`decide(request)`** (`decide.ts`) asks the selected provider. When none is set up, or its call fails, the summarizer model answers in the same shape through structured output (`summarizer-fallback.ts`), with rougher probabilities. The result's `source` says which one answered. Use it when a judgment must come back even if it is slower and costs more.
- **`configuredDecisionProviderFrom(settings)?.decideFrom(settings, request)`** asks the decision model only, and has no provider when none is set up. Use it for work that runs on every typing pause, where the summarizer would cost far more per call.

A provider call gives up after 10 s, and is tried again once after a network error, a 5xx or a 429. A response without an answer to every question throws.

## Providers

Settings → Decision model picks one (`settings.decision.provider`). Unset means Gamut.

| Provider | Model | Key | Wire format |
|---|---|---|---|
| Gamut (`platform`) | GPT-6 Luna | the Gamut account's platform token; nothing to set up | OpenAI Decisions through the platform proxy (`/v1/openai/decisions`) |
| OpenAI | GPT-6 Luna | `openaiDecisionApiKey` or `OPENAI_DECISION_API_KEY`, separate from OpenAI voice's key | OpenAI Decisions |
| TypeSafe | Jev | `typesafeApiKey` or `TYPESAFE_API_KEY` | System One |
| Cloudflare | Clef | `cloudflareApiToken` or `CLOUDFLARE_API_TOKEN`, plus `cloudflareAccountId` or `CLOUDFLARE_ACCOUNT_ID` | System One in a Workers AI envelope |

A saved key wins over the env var. Settings checks a key with `POST /api/settings/validate-decision-key` before it saves it. Each provider has one model (`builtin-catalogs.ts`).

To add a provider, subclass `BaseDecisionProvider` (endpoint, key check URL, `encode`, `decode`), add its id to `DECISION_PROVIDER_IDS` and `DECISION_CATALOGS`, and register it in `index.ts` and the Settings tab (`decision-tab.tsx`). Callers never branch on which provider it is.

## Where it is used

| Feature | Question | Call | Without an answer |
|---|---|---|---|
| Auto model (`auto-model/suggest-tier.ts`, `POST /api/agents/:id/suggest-model-tier`) | `choice` of quick, task or deep work for a new chat's first message; a second `choice` when the person wrote model guidance | provider only | no tier is suggested |
| Agent suggestion (`auto-agent/suggest-agent.ts`) for todos (`POST /api/todos/suggest-agent`) and quick dispatch (`POST /api/agent-suggestion`) | `choice` among the 20 most recently used agents | provider only | no agent is suggested, also when the top agent is not at least twice as likely as the next |
| Prompt rules (`proxy/rules/prompt.ts`) | one `yesno` per rule, all in one call | `decide()` | the request goes to review |

## Thresholds

Each feature's wording and thresholds were tuned on sample messages or requests, and the comment at each constant says what was measured. Measure again before you change a question's wording or a threshold. Providers scale probabilities differently, so compare probabilities with each other (as agent suggestion does) rather than with a fixed number where you can.
