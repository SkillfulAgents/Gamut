# Keenable web search

Choose **Settings → Web → Keenable** and start a new agent session. Gamut uses
Keenable for web search and for reading full pages.

Without a key, the host calls Keenable's public endpoints
(`https://api.keenable.ai/v1/search/public` and `/v1/fetch/public`), which are
rate-limited per IP and identify the caller with `X-Keenable-Title: Gamut`.
Add a key in Settings or set `KEENABLE_API_KEY` to use your Keenable account's
limits at `https://api.keenable.ai/v1/search` and `/v1/fetch`. A saved key
takes precedence over the environment variable. Saving a key runs a
one-result search to check it.

The selection is saved as `webProvider: "keenable"`. With no selection, the
default is Gamut for signed-in users and Native otherwise.

The host sends the query, the result count (capped like every vendor), one
requested domain as `site`, excluded domains and the publication date range.
With several requested domains it searches without `site` and keeps only those
hosts and their subdomains. The operator's site policy is applied to returned
links as for every vendor. Answer cards are turned off so every hit is a web
result.

[Keenable documentation](https://docs.keenable.ai) ·
[Pricing](https://docs.keenable.ai/pricing) ·
[Data and privacy](https://docs.keenable.ai/data-privacy)
