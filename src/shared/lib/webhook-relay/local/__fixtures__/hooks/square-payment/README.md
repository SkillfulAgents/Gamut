# square-payment

Provenance: Square webhook signature docs recipe (HMAC-SHA256 base64 over
notification_url + raw body, header "x-square-hmacsha256-signature").
Exercises the {url} template variable — the sender signs the URL WE minted, so
url-inclusive schemes work at our edge. Regenerating via Square's
WebhooksHelper is the SUP-355 follow-up.
