# trailing-newline-body

Byte-exactness trap: trailing newline (a classic re-serialization casualty). Signed over the exact bytes → must
verify; any re-encoding between receipt and HMAC breaks this fixture.
