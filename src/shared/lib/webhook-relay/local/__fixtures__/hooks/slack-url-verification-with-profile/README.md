# slack-url-verification-with-profile

Same Slack handshake as slack-url-verification, but the endpoint has a
verification profile configured and the request is UNSIGNED. Pins the
ordering: the handshake auto-responder runs BEFORE verification, so
registration still succeeds after a secret is attached.
