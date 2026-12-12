# Context.dev web search

Choose **Settings → Web Search → Context.dev** and add a Context.dev API key, or set
`CONTEXT_DEV_API_KEY` on the host. Saved settings take precedence over the environment.
The selected provider is used on the next chat turn. Page reading stays with the
agent's native WebFetch tool; the automatic Gamut/Native defaults do not change.

Queries must contain 1–500 characters, and responses are capped at 2 MiB.
Search requests go to `https://api.context.dev/v1/web/search` with Highlights enabled.
Successful Highlights supply snippets; when a page's Highlights are unavailable,
results use basic descriptions with an explicit warning. Incomplete or invalid
responses fail the search. A refused key is never retried anonymously.

Saving a key runs a search to verify access and consumes Context credits. Searches
request at least 10 results, then return the caller's limit (up to 25). Exclusions
are filtered locally from up to 25 candidates, so the returned count may be lower.
Bare domain filters include subdomains. Exact publication-date ranges and filters
containing paths, schemes or wildcards are rejected. The operator's Allowed sites
and Blocked sites rules are still enforced separately by the host.

[Context search documentation](https://docs.context.dev/api-reference/web-scraping/search)
