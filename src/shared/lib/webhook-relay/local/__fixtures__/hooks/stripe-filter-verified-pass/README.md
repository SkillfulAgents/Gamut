# stripe-filter-verified-pass

Stripe-signed delivery where the filter combines the verification result with
a body predicate: 'verified && body.type == "invoice.payment_failed"'. Pins
that the filter runs AFTER verification and sees its outcome.
