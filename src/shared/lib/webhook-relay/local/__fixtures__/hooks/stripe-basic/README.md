# stripe-basic

Provenance: Stripe's documented scheme (https://docs.stripe.com/webhooks —
"Verify webhook signatures manually"): signed_payload = "{timestamp}.{body}",
HMAC-SHA256 hex, header "Stripe-Signature: t=<ts>,v1=<sig>". Signature
generated with node:crypto per that recipe; regenerating via
stripe-node generateTestHeaderString is the SUP-355 follow-up.

Knobs: hex · {timestamp}.{body} · structured t=/v1= header parsing with the
replay timestamp embedded in the signature header itself.
