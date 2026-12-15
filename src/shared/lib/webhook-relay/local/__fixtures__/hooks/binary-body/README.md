# binary-body

Byte-exactness trap: binary (invalid UTF-8) body — envelope stores base64. Signed over the exact bytes → must
verify; any re-encoding between receipt and HMAC breaks this fixture.
