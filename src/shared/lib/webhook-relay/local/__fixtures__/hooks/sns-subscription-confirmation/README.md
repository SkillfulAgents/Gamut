# sns-subscription-confirmation

Deferred-class handshake: AWS SNS SubscriptionConfirmation asks the receiver
to FETCH SubscribeURL — an SSRF vector, deliberately unsupported in v1. Pinned
behavior: recognized via the x-amz-sns-message-type header, recorded as a
handshake row, answered 200 {"ok":true}, and SubscribeURL is NEVER fetched
(the conformance runner stubs global fetch to prove no outbound request).
