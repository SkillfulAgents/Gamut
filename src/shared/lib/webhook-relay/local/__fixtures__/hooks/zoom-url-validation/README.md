# zoom-url-validation

Deferred-class handshake: Zoom's endpoint.url_validation expects an
encryptedToken HMAC'd with a pre-shared secret we don't have at registration
time. Pinned v1 behavior: the attempt is recorded as a handshake row and the
response is a generic 200 {"ok":true} WITHOUT encryptedToken — Zoom
registration fails visibly on Zoom's side instead of silently succeeding.
