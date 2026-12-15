# slack-event

Provenance: Slack "Verifying requests from Slack" docs recipe
(https://api.slack.com/authentication/verifying-requests-from-slack) with the
tutorial's example signing secret and form body; basestring
"v0:{timestamp}:{body}", HMAC-SHA256 hex, header "X-Slack-Signature: v0=...".
Signature generated with node:crypto per that recipe.

Knobs: hex · v0:{timestamp}:{body} · v0= prefix · form-encoded body ·
timestamp header replay window.
