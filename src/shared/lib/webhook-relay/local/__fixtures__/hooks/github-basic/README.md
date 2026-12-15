# github-basic

Provenance: GitHub webhook validation docs worked example —
https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
(secret "It's a Secret to Everybody", payload "Hello, World!", documented digest
757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17). The
generator script ASSERTS the computed signature equals the documented value —
this fixture cross-validates the reference implementation against the vendor.

Knobs: hex · {body} · sha256= prefix · no timestamp (no replay window).
