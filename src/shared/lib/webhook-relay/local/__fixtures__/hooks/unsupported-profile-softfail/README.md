# unsupported-profile-softfail

Registry row carries a verification profile this engine can't express (an
asymmetric scheme, e.g. SendGrid's ECDSA) — the write boundary rejects these
today, but rows may predate engine changes. Pinned soft-fail: the event flows
verified:false; never a 500, never verified:true.
