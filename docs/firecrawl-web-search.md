# Firecrawl web search and page reading

Choose **Settings → Web → Firecrawl** and start a new agent session. Firecrawl then
serves both web tools, search and page reading, with every model.

Without a key, Firecrawl allows a number of requests and credits per day for each IP
address and does not publish the numbers. The reply to a request over the limit says
when they reset, which need not be 00:00 UTC. Everyone behind
the same address shares them, so a deployment used by several people should have a
key. Add one in Settings or set `FIRECRAWL_API_KEY` to use your Firecrawl account's
credits and limits. A saved key takes precedence over the environment variable.
Saving a key checks it by reading the account's credit balance, which costs nothing.
Once a key is configured it is sent with every request: a rejected key is an error,
never a fall back to keyless use.

The selection is saved as `webProvider: "firecrawl"`. It is never chosen
automatically, not even when a key is set: with no selection, the default is Gamut
for signed-in users and Native otherwise.

**What is sent to Firecrawl:** the agent's search queries, and the full URL of every
page it reads with the web fetch tool, query string included. Firecrawl loads the page
from its own servers, so it cannot read pages on your machine, on a private network or
behind a sign-in. Self-hosted Firecrawl is not supported.

## Search

The host calls `POST https://api.firecrawl.dev/v2/search` for web results. Firecrawl
takes either included or excluded domains, so with both it searches the included ones
and the host applies the exclusions to what comes back. A `*.` exclusion also stays on
the host, because Firecrawl would drop the parent domain too. A requested domain
includes its subdomains.

Publication dates are sent as a range of whole days. Web results carry no date of
their own, so the host cannot check them.

## Page reading

The host calls `POST https://api.firecrawl.dev/v2/scrape` for the page's main content
as Markdown.

- A copy Firecrawl already holds is used if it is under an hour old. The page is not
  added to Firecrawl's shared cache.
- A PDF costs one credit per page, so at most 50 pages are read. The text then starts
  with how many of the pages it covers.
- A page that answers with an HTTP error, cannot be reached or has no content is an
  error that says why, never an empty page.

## Limits and failures

In the cloud the agent's request to the host is cut at 30 seconds, so each call has 25
seconds for everything, and Firecrawl is asked to give up after 20. Only a fault on
Firecrawl's side is retried, once. A reached limit is not: the agent is told which limit
it reached, when Firecrawl says it resets, and, without a key, that a key raises it. Only
a reply that marks the keyless free tier's limit is called the free daily limit; a
per-minute rate limit is called a rate limit.

The allowed and blocked sites policy applies to both tools. A blocked URL is never sent
to Firecrawl, and a page that redirected to a blocked site is withheld.

[Firecrawl API reference](https://docs.firecrawl.dev/api-reference/v2-introduction) ·
[Keyless limits](https://docs.firecrawl.dev/rate-limits) ·
[Firecrawl privacy policy](https://www.firecrawl.dev/privacy-policy)
