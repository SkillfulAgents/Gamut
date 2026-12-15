# standard-webhooks-basic

Provenance: Standard Webhooks spec / svix docs example
(https://www.standardwebhooks.com/ — secret whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw,
msg id msg_p5jXN8AQM9LWM0D4loKWxJek, timestamp 1614265330, payload {"test": 2432232314}).
Signature generated with node:crypto per the spec recipe
(HMAC-SHA256 over "{id}.{timestamp}.{body}" with the base64-decoded secret);
importing the official spec vector suite wholesale is the SUP-355 follow-up.

Knobs: base64 · {webhook_id}.{timestamp}.{body} · "v1," scheme prefix ·
secret_encoding=base64 · pinned now inside tolerance of the vector timestamp.
