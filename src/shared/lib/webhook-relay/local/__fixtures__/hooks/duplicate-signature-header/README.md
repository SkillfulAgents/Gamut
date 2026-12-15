# duplicate-signature-header

The signature header sent twice (arrives comma-joined). Pinned behavior:
candidates are any-of across both values, so the request verifies when the
FIRST copy is the valid one.
