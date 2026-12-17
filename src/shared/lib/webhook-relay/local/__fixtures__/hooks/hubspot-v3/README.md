# hubspot-v3

Provenance: HubSpot v3 request-signature docs recipe (HMAC-SHA256 base64 over
method + URL + body + x-hubspot-request-timestamp, timestamp in MILLISECONDS,
5-minute tolerance). Exercises the {method} and {url} template variables and
the millisecond-timestamp normalization in the replay window.
