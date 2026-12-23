# TinyFish web search

Choose **Settings → Web Search → TinyFish** and add a TinyFish API key, or set
`TINYFISH_API_KEY` on the host. A saved key takes precedence over the
environment variable. Saving a key runs one search to check it. Searches use
TinySearch, TinyFish's web search API for agents, and pages are read with
TinyFetch. To have the agent read URLs directly, set **Read pages with** to
**Native WebFetch**. The choice takes effect on the next chat turn.

The selection is saved as `webProvider: "tinyfish"`. With no selection, the
default is Gamut for signed-in users and Native otherwise.

Searches go to `GET https://api.search.tinyfish.ai` with the key in `X-API-Key`.
The host sends the query (1–2,000 characters), the requested and excluded
domains and the publication date range as `after_date` / `before_date`. No
location or language is sent, so results use TinySearch's US/English default.
TinySearch has no result-count parameter; the host returns up to the caller's
limit from what it sends back.

Requested domains are sent as bare hosts (a scheme and a leading `www.` are
dropped) and are matched again on the host against returned links, subdomains
included. A path (`docs.python.org/3`) is matched on the host only. A `*.` or
path exclusion is applied on the host only, because sending its host would drop
more than was asked. If a requested domain is not a usable host name, the
search returns no results and says why, rather than search without it. When the
domain lists together pass TinySearch's 1,000-character limit, they are applied
on the host only. The operator's Allowed sites and Blocked sites rules are still
enforced separately.

When TinyFish is the page reader, the host sends the URL to
`POST https://api.fetch.tinyfish.ai` for Markdown, with a 20-second per-URL
budget, and accepts a cached copy up to an hour old. A page longer than the
route's 100,000-character cap is cut and ends with a note giving its full
length. A page TinyFetch could not read (blocked, missing, empty, a login wall)
is an ordinary outcome for the agent and is not reported as a fault.

Each call has 25 seconds for all of its attempts. A 429 or 5xx is retried once;
a timed-out call is not sent again. Errors carry TinyFish's error code, plus
what the user can do in Settings when the key or the account is the cause. The
key is checked before any request, and an error never contains it. Requests
also send `X-TF-Client-Name: gamut`.

[TinySearch API](https://docs.tinyfish.ai/tinysearch/api/search) ·
[TinyFetch API](https://docs.tinyfish.ai/tinyfetch/api/fetch)
