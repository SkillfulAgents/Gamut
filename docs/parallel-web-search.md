# Parallel web search and page reading

Select **Settings → Web → Parallel** to use the free, keyless Parallel Search MCP
at `https://search.parallel.ai/mcp`. Start a new agent session after changing the
provider. It serves both web tools, search and page reading, and works with every
model. No API key or Gamut account is needed for this provider. Anonymous requests
have lower rate limits than authenticated Parallel requests; Parallel does not
publish the number. This integration always uses anonymous requests.

**What is sent to Parallel:** the agent's search queries, and the full URL of every
page it reads with the web fetch tool, query string included. Parallel loads the
page from its own servers (or its cache), so it cannot read pages on your machine,
on a private network or behind a sign-in. The agent's browser and shell are not
affected.

The selection is saved as `webProvider: "parallel"`. It is opt-in: when no provider
is selected, Gamut remains the default when signed in, otherwise Native. Existing
Native and Exa selections retain their behavior.

Each call runs in its own MCP session: the host initializes it, checks that the
server offers the tool, calls `web_search` or `web_fetch`, and closes it. It sends a
Gamut User-Agent and does not read saved or environment Parallel credentials. A
provider failure is reported to the agent rather than silently switching providers.

## Search

Search requests use the same 15-second per-request timeout and transient retry
policy as the other host providers. Results map to the existing ranked hits and
agent tool text. Result count is capped locally. Domain and publication-date
constraints are sent in the search objective and enforced on returned hits. A
requested domain also matches its subdomains. Results without a usable publication
date are kept when a date range is requested.

## Page reading

The host asks for the page's full content as Markdown and cuts it to the length the
agent asked for, and to 100,000 characters at most. A page Parallel cannot read
(missing, unreachable, empty) is an error that says why, never an empty page.

A page that is not in Parallel's cache is loaded live, which can take longer than 15
seconds. In the cloud the agent's request to the host is cut at 30 seconds, so all
requests of one fetch share a 25-second budget, and nothing is retried once it is
spent.

## Allowed and blocked sites

The host's allowed and blocked site policy applies to both tools: blocked search
results are removed, and a blocked URL is never sent to Parallel. Parallel follows
redirects and does not report where they led, so a page on an allowed site that
redirects to a blocked one is not caught.

See [Parallel Search MCP documentation](https://docs.parallel.ai/integrations/mcp/search-mcp)
for the service's tool interface.
