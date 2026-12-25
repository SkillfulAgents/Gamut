// Ported from the platform proxy (SkillfulAgents/platform, apps/proxy/src/webhooks/vendor-schemes.test.ts),
// so the local relay verifies and filters exactly as the platform relay does.
/**
 * Vendor-scheme conformance: 15 popular webhook providers, each test built
 * from the vendor's OFFICIAL documentation (doc URLs in each describe).
 *
 * Two classes of assertion:
 *  - Supported vendors (11): a request signed exactly per the documented
 *    scheme — using the vendor's published test vector verbatim where one
 *    exists (GitHub, Slack, Svix/Standard-Webhooks, HubSpot v3), otherwise
 *    node:crypto following the documented recipe — must come back `verified`
 *    under the profile an agent would configure, and `failed` when tampered.
 *  - Unsupported vendors (4): schemes outside the engine's HMAC vocabulary
 *    (Twilio's sorted-form-params, SendGrid's ECDSA, Discord's Ed25519,
 *    Mailgun's in-body signature) must be REJECTED at profile-config time —
 *    never silently accepted as a profile that then can't verify.
 *
 * Signatures here are computed with node:crypto, independent of the engine's
 * WebCrypto path — agreement between the two implementations is the point.
 */
import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import {
  verifySignature,
  validateVerificationProfile,
  type HmacProfile as VerificationProfile,
} from "./verification";

function toBytes(body: string): Uint8Array {
  return new Uint8Array(Buffer.from(body, "utf8"));
}

function verify(
  profile: VerificationProfile,
  req: {
    body: string;
    headers: Record<string, string>;
    url?: string;
    method?: string;
    nowSecs?: number;
  },
) {
  return verifySignature(profile, {
    bodyBytes: toBytes(req.body),
    headers: new Headers(req.headers),
    url: req.url ?? "https://proxy.example.com/v1/hooks/whep_00000000-0000-4000-8000-000000000001",
    method: req.method ?? "POST",
    nowSecs: req.nowSecs ?? 1_700_000_000,
  });
}

// ---------------------------------------------------------------------------
// GitHub — docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
// HMAC-SHA256 of the raw body, hex, "sha256=" prefix in X-Hub-Signature-256.
// The docs publish an official test vector; asserted verbatim below.
// ---------------------------------------------------------------------------
describe("GitHub", () => {
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "x-hub-signature-256",
    prefix: "sha256=",
    template: "{body}",
    secret: "It's a Secret to Everybody", // official doc-vector secret
  };
  const DOC_BODY = "Hello, World!";
  const DOC_SIGNATURE =
    "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

  it("verifies the officially documented test vector", async () => {
    // Guard the recipe itself against the published digest first.
    const recomputed = createHmac("sha256", profile.secret).update(DOC_BODY).digest("hex");
    expect(`sha256=${recomputed}`).toBe(DOC_SIGNATURE);

    const result = await verify(profile, {
      body: DOC_BODY,
      headers: { "x-hub-signature-256": DOC_SIGNATURE },
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("accepts uppercase hex (case-insensitive compare)", async () => {
    const upper = DOC_SIGNATURE.replace(/^sha256=/, "sha256=").toUpperCase().replace("SHA256=", "sha256=");
    const result = await verify(profile, {
      body: DOC_BODY,
      headers: { "x-hub-signature-256": upper },
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects a tampered body", async () => {
    const result = await verify(profile, {
      body: "Hello, World?",
      headers: { "x-hub-signature-256": DOC_SIGNATURE },
    });
    expect(result.outcome).toBe("failed");
  });

  it("verifies the legacy X-Hub-Signature (HMAC-SHA1) variant", async () => {
    const sig = createHmac("sha1", profile.secret).update(DOC_BODY).digest("hex");
    const result = await verify(
      { ...profile, algorithm: "hmac-sha1", header: "x-hub-signature", prefix: "sha1=" },
      { body: DOC_BODY, headers: { "x-hub-signature": `sha1=${sig}` } },
    );
    expect(result).toEqual({ outcome: "verified" });
  });
});

// ---------------------------------------------------------------------------
// Stripe — docs.stripe.com/webhooks (Verify manually)
// HMAC-SHA256 over "<t>.<raw body>", hex, in Stripe-Signature "t=..,v1=..".
// The whsec_ secret is used VERBATIM as a UTF-8 key (no base64 decode —
// stripe-node passes it straight to createHmac). Multiple v1 during secret
// rolls; a fake v0 accompanies test events and must not break verification.
// ---------------------------------------------------------------------------
describe("Stripe", () => {
  const secret = "whsec_stripe_vendor_check_secret_0001";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "stripe-signature",
    template: "{timestamp}.{body}",
    secret,
  };
  const body = '{"id":"evt_1","type":"payment_intent.succeeded"}';
  const t = 1_700_000_000;
  const sign = (key: string, ts: number, payload: string) =>
    createHmac("sha256", key).update(`${ts}.${payload}`).digest("hex");

  it("verifies a documented-scheme signature", async () => {
    const result = await verify(profile, {
      body,
      headers: { "stripe-signature": `t=${t},v1=${sign(secret, t, body)}` },
      nowSecs: t + 60,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("verifies during a secret roll (two v1 entries, ours second)", async () => {
    const other = sign("whsec_previous_rolled_secret", t, body);
    const result = await verify(profile, {
      body,
      headers: { "stripe-signature": `t=${t},v1=${other},v1=${sign(secret, t, body)}` },
      nowSecs: t + 60,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("is not broken by the fake v0 sent for test events", async () => {
    const result = await verify(profile, {
      body,
      headers: {
        "stripe-signature": `t=${t},v1=${sign(secret, t, body)},v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39`,
      },
      nowSecs: t + 60,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects a replay outside the 5-minute tolerance", async () => {
    const result = await verify(profile, {
      body,
      headers: { "stripe-signature": `t=${t},v1=${sign(secret, t, body)}` },
      nowSecs: t + 301,
    });
    expect(result).toEqual({ outcome: "failed", reason: "timestamp_out_of_tolerance" });
  });

  it("rejects a tampered body", async () => {
    const result = await verify(profile, {
      body: body.replace("succeeded", "failed"),
      headers: { "stripe-signature": `t=${t},v1=${sign(secret, t, body)}` },
      nowSecs: t + 60,
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Slack — api.slack.com/authentication/verifying-requests-from-slack
// HMAC-SHA256 over "v0:<timestamp>:<raw body>", hex, "v0=" prefix in
// X-Slack-Signature; timestamp in X-Slack-Request-Timestamp. The docs publish
// a full worked example; asserted verbatim below.
// ---------------------------------------------------------------------------
describe("Slack", () => {
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "x-slack-signature",
    prefix: "v0=",
    template: "v0:{timestamp}:{body}",
    timestamp_header: "x-slack-request-timestamp",
    secret: "8f742231b10e8888abcd99yyyzzz85a5", // official doc-example signing secret
  };
  const DOC_TS = "1531420618";
  const DOC_BODY =
    "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
  const DOC_SIGNATURE = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503";

  it("verifies the officially documented worked example", async () => {
    const recomputed = createHmac("sha256", profile.secret)
      .update(`v0:${DOC_TS}:${DOC_BODY}`)
      .digest("hex");
    expect(`v0=${recomputed}`).toBe(DOC_SIGNATURE);

    const result = await verify(profile, {
      body: DOC_BODY,
      headers: { "x-slack-signature": DOC_SIGNATURE, "x-slack-request-timestamp": DOC_TS },
      nowSecs: Number(DOC_TS) + 120,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects the doc example when replayed outside tolerance", async () => {
    const result = await verify(profile, {
      body: DOC_BODY,
      headers: { "x-slack-signature": DOC_SIGNATURE, "x-slack-request-timestamp": DOC_TS },
      nowSecs: Number(DOC_TS) + 3600,
    });
    expect(result).toEqual({ outcome: "failed", reason: "timestamp_out_of_tolerance" });
  });

  it("rejects a tampered body", async () => {
    const result = await verify(profile, {
      body: DOC_BODY.replace("roadrunner", "coyote"),
      headers: { "x-slack-signature": DOC_SIGNATURE, "x-slack-request-timestamp": DOC_TS },
      nowSecs: Number(DOC_TS) + 120,
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Shopify — shopify.dev/docs/apps/build/webhooks/subscribe/verify-webhooks
// HMAC-SHA256 of the raw body, BASE64 (not hex!), X-Shopify-Hmac-Sha256.
// ---------------------------------------------------------------------------
describe("Shopify", () => {
  const secret = "shopify_vendor_check_client_secret";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "base64",
    header: "x-shopify-hmac-sha256",
    template: "{body}",
    secret,
  };
  const body = '{"id":820982911946154508,"total_price":"11.00"}';

  it("verifies a documented-scheme signature (base64)", async () => {
    const sig = createHmac("sha256", secret).update(body).digest("base64");
    const result = await verify(profile, {
      body,
      headers: { "x-shopify-hmac-sha256": sig },
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects the hex encoding of the same digest (encoding matters)", async () => {
    const hexSig = createHmac("sha256", secret).update(body).digest("hex");
    const result = await verify(profile, {
      body,
      headers: { "x-shopify-hmac-sha256": hexSig },
    });
    expect(result.outcome).toBe("failed");
  });

  it("rejects a tampered body", async () => {
    const sig = createHmac("sha256", secret).update(body).digest("base64");
    const result = await verify(profile, {
      body: body.replace("11.00", "0.01"),
      headers: { "x-shopify-hmac-sha256": sig },
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Zoom — developers.zoom.us/docs/api/webhooks/#verify-webhook-events
// HMAC-SHA256 over "v0:<x-zm-request-timestamp>:<raw body>", hex, carried as
// "v0=<hex>" in x-zm-signature. (Zoom's docs define no replay window; our
// engine's default 300s tolerance is a strictly-stronger stance.)
// ---------------------------------------------------------------------------
describe("Zoom", () => {
  const secret = "zoom_vendor_check_secret_token";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "x-zm-signature",
    prefix: "v0=",
    template: "v0:{timestamp}:{body}",
    timestamp_header: "x-zm-request-timestamp",
    secret,
  };
  const body = '{"event":"meeting.started","payload":{"object":{"id":"123456789"}}}';
  const ts = "1700000000";

  it("verifies a documented-scheme signature", async () => {
    const sig = createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
    const result = await verify(profile, {
      body,
      headers: { "x-zm-signature": `v0=${sig}`, "x-zm-request-timestamp": ts },
      nowSecs: 1_700_000_060,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects a signature computed without the v0: framing", async () => {
    const sig = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
    const result = await verify(profile, {
      body,
      headers: { "x-zm-signature": `v0=${sig}`, "x-zm-request-timestamp": ts },
      nowSecs: 1_700_000_060,
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Dropbox — dropbox.com/developers/reference/webhooks#notifications
// HMAC-SHA256 of the raw body, hex, X-Dropbox-Signature (no prefix).
// ---------------------------------------------------------------------------
describe("Dropbox", () => {
  const secret = "dropbox_vendor_check_app_secret";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "x-dropbox-signature",
    template: "{body}",
    secret,
  };
  const body = '{"list_folder":{"accounts":["dbid:AAH4f99T0taONIb-OurWxbNQ6ywGRopQngc"]}}';

  it("verifies a documented-scheme signature", async () => {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const result = await verify(profile, { body, headers: { "x-dropbox-signature": sig } });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects a signature made with the wrong secret", async () => {
    const sig = createHmac("sha256", "not_the_app_secret").update(body).digest("hex");
    const result = await verify(profile, { body, headers: { "x-dropbox-signature": sig } });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Linear — linear.app/developers/webhooks#securing-webhooks
// HMAC-SHA256 of the raw body, hex, Linear-Signature. (A Linear-Timestamp
// header and a webhookTimestamp payload field exist but are NOT part of the
// signature — replay checking is left to the payload field per the docs.)
// ---------------------------------------------------------------------------
describe("Linear", () => {
  const secret = "linear_vendor_check_signing_secret";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "linear-signature",
    template: "{body}",
    secret,
  };
  const body = '{"action":"create","type":"Issue","webhookTimestamp":1700000000000}';

  it("verifies a documented-scheme signature", async () => {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const result = await verify(profile, {
      body,
      headers: { "linear-signature": sig, "linear-timestamp": "1700000000000" },
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects a tampered body", async () => {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const result = await verify(profile, {
      body: body.replace("create", "remove"),
      headers: { "linear-signature": sig },
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Intercom — developers.intercom.com/docs/webhooks (Signed notifications)
// HMAC-**SHA1** of the raw body, hex, "sha1=" prefix in X-Hub-Signature.
// ---------------------------------------------------------------------------
describe("Intercom", () => {
  const secret = "intercom_vendor_check_client_secret";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha1",
    encoding: "hex",
    header: "x-hub-signature",
    prefix: "sha1=",
    template: "{body}",
    secret,
  };
  const body = '{"type":"notification_event","topic":"conversation.user.created"}';

  it("verifies a documented-scheme signature (HMAC-SHA1)", async () => {
    const sig = createHmac("sha1", secret).update(body).digest("hex");
    const result = await verify(profile, { body, headers: { "x-hub-signature": `sha1=${sig}` } });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects an HMAC-SHA256 digest under the SHA-1 profile", async () => {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const result = await verify(profile, { body, headers: { "x-hub-signature": `sha1=${sig}` } });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Square — developer.squareup.com/docs/webhooks/step3validate
// HMAC-SHA256 over <notification URL><raw body>, BASE64, in
// x-square-hmacsha256-signature. Exercises the {url} template variable.
// ---------------------------------------------------------------------------
describe("Square", () => {
  const secret = "square_vendor_check_signature_key";
  const notificationUrl = "https://proxy.example.com/v1/hooks/whep_00000000-0000-4000-8000-000000000002";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "base64",
    header: "x-square-hmacsha256-signature",
    template: "{url}{body}",
    secret,
  };
  const body = '{"merchant_id":"6SSW7HV8K2ST5","type":"payment.created"}';

  it("verifies a documented-scheme signature (URL + body)", async () => {
    const sig = createHmac("sha256", secret).update(notificationUrl + body).digest("base64");
    const result = await verify(profile, {
      body,
      url: notificationUrl,
      headers: { "x-square-hmacsha256-signature": sig },
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects when the delivery URL differs from the signed URL", async () => {
    const sig = createHmac("sha256", secret).update(notificationUrl + body).digest("base64");
    const result = await verify(profile, {
      body,
      url: notificationUrl + "?replayed=1",
      headers: { "x-square-hmacsha256-signature": sig },
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Standard Webhooks / Svix — standardwebhooks.com spec;
// docs.svix.com/receiving/verifying-payloads/how-manual (used by Clerk,
// Resend, Brex, ...). HMAC-SHA256 over "<id>.<timestamp>.<body>" with the
// BASE64-DECODED whsec_ key, base64 signature as "v1,<b64>" (space-separated
// list for rotation). The Svix docs publish a full vector; asserted verbatim.
// ---------------------------------------------------------------------------
describe("Standard Webhooks / Svix", () => {
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "base64",
    header: "webhook-signature",
    template: "{webhook_id}.{timestamp}.{body}",
    timestamp_header: "webhook-timestamp",
    webhook_id_header: "webhook-id",
    secret: "whsec_plJ3nmyCDGBKInavdOK15jsl", // official Svix doc-vector secret
    secret_encoding: "base64",
  };
  const DOC_ID = "msg_loFOjxBNrRLzqYUf";
  const DOC_TS = "1731705121";
  const DOC_BODY = '{"event_type":"ping","data":{"success":true}}';
  const DOC_SIGNATURE = "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=";

  const docHeaders = {
    "webhook-id": DOC_ID,
    "webhook-timestamp": DOC_TS,
    "webhook-signature": DOC_SIGNATURE,
  };

  it("verifies the officially documented Svix vector", async () => {
    const key = Buffer.from(profile.secret.slice("whsec_".length), "base64");
    const recomputed = createHmac("sha256", key)
      .update(`${DOC_ID}.${DOC_TS}.${DOC_BODY}`)
      .digest("base64");
    expect(`v1,${recomputed}`).toBe(DOC_SIGNATURE);

    const result = await verify(profile, {
      body: DOC_BODY,
      headers: docHeaders,
      nowSecs: Number(DOC_TS) + 60,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("verifies with rotation: valid signature second in a space-separated list", async () => {
    const result = await verify(profile, {
      body: DOC_BODY,
      headers: {
        ...docHeaders,
        "webhook-signature": `v1,dGhpc0lzTm90QVZhbGlkU2lnbmF0dXJlQXQzMmI= ${DOC_SIGNATURE}`,
      },
      nowSecs: Number(DOC_TS) + 60,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("fails if the whsec_ key is treated as UTF-8 instead of base64", async () => {
    const result = await verify(
      { ...profile, secret_encoding: "utf8" },
      { body: DOC_BODY, headers: docHeaders, nowSecs: Number(DOC_TS) + 60 },
    );
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// HubSpot (v3) — developers.hubspot.com/docs/api/webhooks/validating-requests
// HMAC-SHA256 over <method><uri><body><timestamp> (no delimiters!), BASE64,
// in X-HubSpot-Signature-v3; timestamp header is MILLISECONDS and is signed
// as its raw string. Vector below is the docs' worked example. Exercises
// {method}/{url} template vars + ms-timestamp normalization for tolerance.
// ---------------------------------------------------------------------------
describe("HubSpot v3", () => {
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "base64",
    header: "x-hubspot-signature-v3",
    template: "{method}{url}{body}{timestamp}",
    timestamp_header: "x-hubspot-request-timestamp",
    secret: "cfc68c0b-4b4e-4ef8-b764-95350e4ea479", // docs' example client secret
  };
  const DOC_METHOD = "POST";
  const DOC_URI = "https://webhook.site/335453f5-94b3-49d9-b684-a55354d4b8df";
  const DOC_TS = "1752613922216"; // milliseconds — signed raw
  const DOC_BODY =
    '[{"eventId":531833541,"subscriptionId":3923621,"portalId":48807704,"appId":16111050,"occurredAt":1752613920733,"subscriptionType":"contact.creation","attemptNumber":0,"objectId":138017612137,"changeFlag":"CREATED","changeSource":"CRM_UI","sourceId":"userId:76023669"}]';
  const DOC_SIGNATURE = "gbj1XPRvUt0noT7i7fXfTzOD4sLzQmf0VT28ZYq0EYg=";

  it("verifies the docs' worked example (ms timestamp, method+uri+body+ts)", async () => {
    const recomputed = createHmac("sha256", profile.secret)
      .update(`${DOC_METHOD}${DOC_URI}${DOC_BODY}${DOC_TS}`)
      .digest("base64");
    expect(recomputed).toBe(DOC_SIGNATURE);

    const result = await verify(profile, {
      body: DOC_BODY,
      url: DOC_URI,
      method: DOC_METHOD,
      headers: {
        "x-hubspot-signature-v3": DOC_SIGNATURE,
        "x-hubspot-request-timestamp": DOC_TS,
      },
      nowSecs: Math.floor(Number(DOC_TS) / 1000) + 60,
    });
    expect(result).toEqual({ outcome: "verified" });
  });

  it("rejects the doc example replayed outside the 5-minute tolerance", async () => {
    const result = await verify(profile, {
      body: DOC_BODY,
      url: DOC_URI,
      method: DOC_METHOD,
      headers: {
        "x-hubspot-signature-v3": DOC_SIGNATURE,
        "x-hubspot-request-timestamp": DOC_TS,
      },
      nowSecs: Math.floor(Number(DOC_TS) / 1000) + 3600,
    });
    expect(result).toEqual({ outcome: "failed", reason: "timestamp_out_of_tolerance" });
  });

  it("rejects when the method differs from the signed method", async () => {
    const result = await verify(profile, {
      body: DOC_BODY,
      url: DOC_URI,
      method: "PUT",
      headers: {
        "x-hubspot-signature-v3": DOC_SIGNATURE,
        "x-hubspot-request-timestamp": DOC_TS,
      },
      nowSecs: Math.floor(Number(DOC_TS) / 1000) + 60,
    });
    expect(result.outcome).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// UNSUPPORTED SCHEMES — the engine must refuse these at config time (strict
// validator), never accept a profile it cannot honor.
// ---------------------------------------------------------------------------

// Twilio — twilio.com/docs/usage/security. HMAC-SHA1, base64, but the signed
// string is <full URL> + <POST params sorted alphabetically by key, each as
// <key><value> with no delimiters>. Sorting/param-extraction has no template
// knob. The docs publish a full vector; we reproduce it to pin the scheme,
// then prove the engine (a) can't be tricked into verifying it with the
// closest expressible profile and (b) rejects a sorted-params template var.
describe("Twilio (unsupported: sorted form params)", () => {
  const DOC_AUTH_TOKEN = "12345";
  const DOC_URL = "https://example.com/myapp.php?foo=1&bar=2";
  const DOC_PARAMS: Record<string, string> = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675310",
    Digits: "1234",
    From: "+14158675310",
    To: "+18005551212",
  };
  const DOC_SIGNATURE = "L/OH5YylLD5NRKLltdqwSvS0BnU=";

  it("reproduces the documented vector (scheme pinned)", () => {
    const signed =
      DOC_URL +
      Object.keys(DOC_PARAMS)
        .sort()
        .map((k) => `${k}${DOC_PARAMS[k]}`)
        .join("");
    const sig = createHmac("sha1", DOC_AUTH_TOKEN).update(signed).digest("base64");
    expect(sig).toBe(DOC_SIGNATURE);
  });

  it("never verifies a real Twilio request under the closest expressible profile", async () => {
    const formBody = new URLSearchParams(DOC_PARAMS).toString();
    const result = await verify(
      {
        algorithm: "hmac-sha1",
        encoding: "base64",
        header: "x-twilio-signature",
        template: "{url}{body}",
        secret: DOC_AUTH_TOKEN,
      },
      {
        body: formBody,
        url: DOC_URL,
        headers: { "x-twilio-signature": DOC_SIGNATURE },
      },
    );
    expect(result.outcome).toBe("failed"); // and NEVER "verified"
  });

  it("rejects a sorted-params template variable at config time", () => {
    const result = validateVerificationProfile({
      algorithm: "hmac-sha1",
      encoding: "base64",
      header: "x-twilio-signature",
      template: "{url}{sorted_params}{body}",
      secret: DOC_AUTH_TOKEN,
    });
    expect(result.ok).toBe(false);
  });
});

// SendGrid — docs.sendgrid.com Event Webhook security features: ECDSA P-256 /
// SHA-256, base64 DER signature in X-Twilio-Email-Event-Webhook-Signature
// over <timestamp><body>. Asymmetric — not expressible as an HMAC profile.
describe("SendGrid (unsupported: ECDSA)", () => {
  it("rejects an ECDSA algorithm at config time", () => {
    const result = validateVerificationProfile({
      algorithm: "ecdsa-p256",
      encoding: "base64",
      header: "x-twilio-email-event-webhook-signature",
      template: "{timestamp}{body}",
      timestamp_header: "x-twilio-email-event-webhook-timestamp",
      secret: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE_fake_public_key",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("algorithm");
  });
});

// Discord — discord.com/developers/docs/interactions/overview. Ed25519 over
// <timestamp><body>, hex signature in X-Signature-Ed25519 verified against
// the app's public key. Asymmetric — not expressible as an HMAC profile.
describe("Discord (unsupported: Ed25519)", () => {
  it("rejects an Ed25519 algorithm at config time", () => {
    const result = validateVerificationProfile({
      algorithm: "ed25519",
      encoding: "hex",
      header: "x-signature-ed25519",
      template: "{timestamp}{body}",
      timestamp_header: "x-signature-timestamp",
      secret: "discord_fake_public_key_hex",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("algorithm");
  });
});

// Mailgun — documentation.mailgun.com webhooks: no signature header at all;
// the JSON body carries a signature object and the HMAC is computed over
// <timestamp><token> — two values extracted FROM the body. Field extraction
// has no template knob.
describe("Mailgun (unsupported: signature inside the JSON body)", () => {
  it("rejects body-field template variables at config time", () => {
    const result = validateVerificationProfile({
      algorithm: "hmac-sha256",
      encoding: "hex",
      header: "content-type", // no signature header exists at all
      template: "{timestamp}{token}{body}",
      secret: "mailgun_fake_signing_key",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("token");
    // And the docs-faithful body-less variant is rejected too ({body} required).
    expect(
      validateVerificationProfile({
        algorithm: "hmac-sha256",
        encoding: "hex",
        header: "content-type",
        template: "{timestamp}{token}",
        secret: "mailgun_fake_signing_key",
      }).ok,
    ).toBe(false);
  });
});
