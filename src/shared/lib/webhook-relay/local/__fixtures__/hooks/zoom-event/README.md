# zoom-event

Provenance: Zoom "Verify webhook events" docs recipe
(message = "v0:{x-zm-request-timestamp}:{body}", HMAC-SHA256 hex, header
"x-zm-signature: v0=<sig>"). Same knob shape as Slack — proves the generic
profile covers both without provider-specific code.
