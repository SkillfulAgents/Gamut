# Exa web search and page reading

Choose **Settings → Web Search → Exa** and start a new agent session. Exa serves both
web tools, search and page reading, and works with every model. An API key is optional.

The agent's search queries, and the full URL of every page it reads with the web
fetch tool, are sent to Exa, with or without a key. Exa loads pages from its own
servers or its cache, so it cannot read pages on your machine, on a private network
or behind a sign-in.

The selection is saved as `webProvider: "exa"`. With no selection, the default is
Gamut for signed-in users and Native otherwise, even when `EXA_API_KEY` is set.

## With a key

Add a key in Settings or set `EXA_API_KEY`; a saved key takes precedence. The host
calls `https://api.exa.ai/search` and `/contents` with it, on your Exa account's
billing and rate limits. Saving a key runs a one-result search to check it.

A key that Exa rejects, or that is out of credit, fails with Exa's answer. The host
never falls back to keyless calls while a key is configured.

## Without a key

The host uses Exa's public MCP server, `https://mcp.exa.ai/mcp`, because the API asks
for payment when there is no key. Removing the key therefore moves an existing Exa
selection to keyless use instead of breaking it.

- **Limits.** Exa limits keyless calls per IP address, by the second and by the day,
  and does not document the numbers. Everyone behind one address shares them, such as
  all users of one deployment. A per-second limit, which an agent searching in
  parallel trips easily, is waited out when Exa says it clears within 3 seconds. Any
  other limit is reported to the agent, with the advice to add a key.
- **Network.** Exa accepts keyless calls only over a direct IPv4 connection.
  `mcp.exa.ai` has no IPv6 address, so the host does not need to force IPv4, but a
  proxy can still get the call refused with a 403. The agent is told that a key is
  needed there.
- **Search** uses the `web_search_advanced_exa` tool, which takes the same domain and
  date filters as the API and answers with the same JSON.
- **Page reading** uses `web_fetch_exa`, which answers in text: a header with the title,
  URL and date, then the page. It returns at most 40,000 bytes of a page per call. The
  host makes one call per page and adds a line saying where the text stops.
- **Time.** In the cloud the agent's request to the host is cut at 30 seconds, so all
  requests of one call, waits included, share a 25-second budget.

A reply the host does not recognise is an error, never "no results" or an empty page.

## Allowed and blocked sites

The host's allowed and blocked site policy applies to both tools: blocked search
results are removed, and a blocked URL is never sent to Exa. Without a key, Exa follows
redirects and does not report where they led, so a page on an allowed site that
redirects to a blocked one is not caught.

[Exa MCP documentation](https://exa.ai/docs/get-started/exa-mcp) ·
[Exa API documentation](https://docs.exa.ai)
