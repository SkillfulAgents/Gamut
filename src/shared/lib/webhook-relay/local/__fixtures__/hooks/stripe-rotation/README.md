# stripe-rotation

Provenance: same recipe as stripe-basic; header carries TWO v1 entries
(t=<ts>,v1=<stale-key sig>,v1=<current sig>) as Stripe sends during signing-
secret rotation. Pins that the SECOND v1 entry matching is sufficient.
