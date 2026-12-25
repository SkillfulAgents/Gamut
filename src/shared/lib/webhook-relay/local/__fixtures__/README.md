# Ingest conformance fixtures

`hooks/` is a copy of the platform proxy's fixtures
(SkillfulAgents/platform, `apps/proxy/src/webhooks/__fixtures__/hooks`, copied
at b668ffbc). Each folder is a recorded delivery (`request.json`), the endpoint
it was posted to (`endpoint.json`, in the platform's registry shape) and what
the platform answers and stores (`expect.json`); its README says where the
vector comes from.

`ingest.conformance.test.ts` runs every one against the local relay, so both
relays answer a sender the same way and hand consumers the same envelope. When
the platform adds or changes a fixture, copy the folder over unchanged rather
than editing it here.
