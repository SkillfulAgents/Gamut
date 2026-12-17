# shopify-order

Provenance: Shopify webhook verification docs recipe (HMAC-SHA256 over the raw
body, base64, header "X-Shopify-Hmac-Sha256"). Signature generated with
node:crypto per that recipe.

Knobs: base64 · {body} · no prefix · no timestamp.
