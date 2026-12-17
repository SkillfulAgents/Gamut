# handshake-skips-filter

Slack url_verification handshake against an endpoint whose filter would
reject everything ('false'... spelled as a predicate no handshake satisfies).
Pinned ordering: the handshake auto-responder runs BEFORE filtering — the
challenge is echoed, the audit row is kind "handshake" with NO filter
annotation. Registration must never be blocked by a filter.
