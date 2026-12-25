# linear-issue

Provenance: Linear webhook docs recipe (HMAC-SHA256 hex of the raw body in the
"linear-signature" header; replay timestamp is a webhookTimestamp FIELD INSIDE
the body). Known-limitation ledger entry: the signature verifies but the
engine's replay window only reads headers, so a day-old webhookTimestamp still
passes — pinned here so the limitation is explicit, not accidental.
