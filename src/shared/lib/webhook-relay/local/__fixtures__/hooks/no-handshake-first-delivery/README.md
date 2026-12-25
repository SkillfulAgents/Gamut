# no-handshake-first-delivery

The majority case: providers like Stripe/GitHub/Linear send no registration
handshake — the first delivery is an ordinary event. No profile configured →
stored as kind:"event", verified:false (capability URL only).
