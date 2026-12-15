# multibyte-utf8-body

Byte-exactness trap: multibyte UTF-8 body. Signed over the exact bytes → must
verify; any re-encoding between receipt and HMAC breaks this fixture.
