// Ported from the platform proxy (SkillfulAgents/platform, apps/proxy/src/webhooks/verification.test.ts),
// so the local relay verifies and filters exactly as the platform relay does.
import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";

import {
  parseSignatureHeader,
  timingSafeEqual,
  validateVerificationProfile,
  verifySignature,
  type HmacProfile as VerificationProfile,
} from "./verification";

const NOW = 1_720_000_000;

function input(overrides: {
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  url?: string;
  method?: string;
  nowSecs?: number;
}) {
  const body = overrides.body ?? "{}";
  return {
    bodyBytes: typeof body === "string" ? new TextEncoder().encode(body) : body,
    headers: new Headers(overrides.headers ?? {}),
    url: overrides.url ?? "https://hooks.example.test/v1/hooks/whep_x",
    method: overrides.method ?? "POST",
    nowSecs: overrides.nowSecs ?? NOW,
  };
}

describe("validateVerificationProfile", () => {
  const base = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "x-sig",
    template: "{body}",
    secret: "s3cret",
  };

  it("accepts a minimal profile", () => {
    const result = validateVerificationProfile(base);
    expect(result.ok).toBe(true);
  });

  it("accepts every optional knob", () => {
    const result = validateVerificationProfile({
      ...base,
      prefix: "sha256=",
      timestamp_header: "x-ts",
      webhook_id_header: "x-id",
      tolerance_secs: 600,
      secret_encoding: "utf8",
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    [{ ...base, algorithm: "ecdsa-p256" }, "algorithm"],
    [{ ...base, encoding: "hex32" }, "encoding"],
    [{ ...base, header: "" }, "header"],
    // Non-token header names make Headers.get() throw a TypeError at delivery
    // time — they must never reach a stored profile.
    [{ ...base, header: "x bad" }, "valid HTTP header name"],
    [{ ...base, header: "x-\nsig" }, "valid HTTP header name"],
    [{ ...base, timestamp_header: "x ts" }, "valid HTTP header name"],
    [{ ...base, webhook_id_header: "x:id" }, "valid HTTP header name"],
    [{ ...base, secret: "" }, "secret"],
    [{ ...base, template: "{timestamp}" }, "{body}"],
    [{ ...base, template: "{body}{sorted_params}" }, "unsupported variables"],
    [{ ...base, tolerance_secs: -5 }, "tolerance_secs"],
    [{ ...base, secret_encoding: "hex" }, "secret_encoding"],
    [{ ...base, secret: "!!not-base64!!", secret_encoding: "base64" }, "base64"],
    // Regex-clean but atob-undecodable (length % 4 === 1): must be rejected at
    // config time or ingest would soft-fail every delivery to verified:false.
    [{ ...base, secret: "whsec_AAAAA", secret_encoding: "base64" }, "base64"],
    [{ ...base, secret: "AAA=====", secret_encoding: "base64" }, "base64"],
    ["not an object", "object"],
    [null, "object"],
  ])("rejects %j", (profile, errorFragment) => {
    const result = validateVerificationProfile(profile);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(errorFragment as string);
  });

  it("accepts a whsec_-prefixed base64 secret", () => {
    const result = validateVerificationProfile({
      ...base,
      secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      secret_encoding: "base64",
    });
    expect(result.ok).toBe(true);
  });
});

describe("parseSignatureHeader", () => {
  it("trims trailing separators without changing the signature", () => {
    expect(parseSignatureHeader("abc,,, def,,")).toEqual({ candidates: ["abc", "def"] });
  });

  it("parses a raw value", () => {
    expect(parseSignatureHeader("abc123")).toEqual({ candidates: ["abc123"] });
  });

  it("strips a configured prefix", () => {
    expect(parseSignatureHeader("sha256=abc", "sha256=")).toEqual({ candidates: ["abc"] });
  });

  it("parses a svix space-separated multi-signature list", () => {
    expect(parseSignatureHeader("v1,first v1,second v2,third")).toEqual({
      candidates: ["first", "second", "third"],
    });
  });

  it("parses a Stripe structured header with embedded timestamp", () => {
    expect(parseSignatureHeader("t=1712000000,v1=aaa,v1=bbb,v0=legacy")).toEqual({
      candidates: ["aaa", "bbb", "legacy"],
      embeddedTimestamp: "1712000000",
    });
  });

  it("handles a duplicated (comma-joined) header", () => {
    expect(parseSignatureHeader("aaa, bbb", undefined)).toEqual({ candidates: ["aaa", "bbb"] });
  });

  it("does not mistake base64 padding for structure", () => {
    expect(parseSignatureHeader("dGVzdA==")).toEqual({ candidates: ["dGVzdA=="] });
  });
});

describe("timingSafeEqual", () => {
  it("matches equal strings", () => {
    expect(timingSafeEqual("abcdef", "abcdef")).toBe(true);
  });
  it("rejects same-length differences", () => {
    expect(timingSafeEqual("abcdef", "abcdeg")).toBe(false);
  });
  it("rejects different lengths", () => {
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });
});

describe("verifySignature", () => {
  const secret = "verify-unit-secret";
  const profile: VerificationProfile = {
    algorithm: "hmac-sha256",
    encoding: "hex",
    header: "x-sig",
    template: "{body}",
    secret,
  };

  it("verifies a correctly signed body", async () => {
    const body = '{"n":1}';
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const result = await verifySignature(profile, input({ body, headers: { "x-sig": sig } }));
    expect(result).toEqual({ outcome: "verified" });
  });

  it("supports hmac-sha1", async () => {
    const body = "sha1 payload";
    const sig = createHmac("sha1", secret).update(body).digest("hex");
    const result = await verifySignature(
      { ...profile, algorithm: "hmac-sha1" },
      input({ body, headers: { "x-sig": sig } }),
    );
    expect(result).toEqual({ outcome: "verified" });
  });

  it("fails on a missing signature header", async () => {
    const result = await verifySignature(profile, input({ body: "{}" }));
    expect(result).toEqual({ outcome: "failed", reason: "missing_signature_header" });
  });

  it("soft-fails (never throws) on a stored profile with an invalid header name", async () => {
    // A row written before header-name validation existed must not 500 every
    // delivery: Headers.get("x bad") throws a TypeError, so the re-validation
    // inside verifySignature has to reject it first.
    const result = await verifySignature({ ...profile, header: "x bad" }, input({ body: "{}" }));
    expect(result.outcome).toBe("unsupported");
  });

  it("fails when a configured timestamp header is absent", async () => {
    const result = await verifySignature(
      { ...profile, timestamp_header: "x-ts", template: "{timestamp}.{body}" },
      input({ body: "{}", headers: { "x-sig": "anything" } }),
    );
    expect(result).toEqual({ outcome: "failed", reason: "missing_timestamp_header" });
  });

  it("soft-fails (unsupported) for a profile the engine cannot express", async () => {
    const result = await verifySignature(
      { ...profile, algorithm: "rsa-sha256" },
      input({ body: "{}", headers: { "x-sig": "sig" } }),
    );
    expect(result.outcome).toBe("unsupported");
  });

  it("enforces the replay window from an embedded Stripe timestamp", async () => {
    const body = '{"stripe":true}';
    const staleTs = String(NOW - 301);
    const sig = createHmac("sha256", secret).update(`${staleTs}.${body}`).digest("hex");
    const result = await verifySignature(
      { ...profile, template: "{timestamp}.{body}" },
      input({ body, headers: { "x-sig": `t=${staleTs},v1=${sig}` } }),
    );
    expect(result).toEqual({ outcome: "failed", reason: "timestamp_out_of_tolerance" });
  });

  // Property check: random bodies × random valid profiles, signed in-test with
  // node:crypto reference code → verifier accepts; one-bit mutation → rejects.
  // Catches knob-combination gaps the curated fixture matrix misses.
  it("round-trips random body/profile combinations and rejects mutations", async () => {
    // Deterministic PRNG (mulberry32) — no flake, reproducible failures.
    let seed = 0x53c327;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: T[]): T => items[Math.floor(rand() * items.length)];

    const templates = [
      "{body}",
      "{timestamp}.{body}",
      "v0:{timestamp}:{body}",
      "{webhook_id}.{timestamp}.{body}",
      "{url}{body}",
      "{method}{url}{body}{timestamp}",
    ];

    for (let round = 0; round < 40; round++) {
      const algorithm = pick(["hmac-sha256", "hmac-sha1"] as const);
      const encoding = pick(["hex", "base64"] as const);
      const template = pick(templates);
      const roundSecret = `round-secret-${Math.floor(rand() * 1e9)}`;

      const bodyLength = 1 + Math.floor(rand() * 200);
      const bodyBytes = new Uint8Array(bodyLength);
      for (let i = 0; i < bodyLength; i++) bodyBytes[i] = Math.floor(rand() * 256);

      const url = "https://hooks.example.test/v1/hooks/whep_prop";
      const method = "POST";
      const ts = String(NOW - Math.floor(rand() * 200));
      const webhookId = `msg_${Math.floor(rand() * 1e9)}`;

      const message = Buffer.concat(
        template.split(/(\{[a-z_]+\})/).map((part) => {
          if (part === "{body}") return Buffer.from(bodyBytes);
          if (part === "{timestamp}") return Buffer.from(ts);
          if (part === "{webhook_id}") return Buffer.from(webhookId);
          if (part === "{url}") return Buffer.from(url);
          if (part === "{method}") return Buffer.from(method);
          return Buffer.from(part);
        }),
      );
      const sig = createHmac(algorithm === "hmac-sha1" ? "sha1" : "sha256", roundSecret)
        .update(message)
        .digest(encoding === "hex" ? "hex" : "base64");

      const roundProfile: VerificationProfile = {
        algorithm,
        encoding,
        header: "x-prop-signature",
        template,
        secret: roundSecret,
        ...(template.includes("{timestamp}") ? { timestamp_header: "x-prop-timestamp" } : {}),
        ...(template.includes("{webhook_id}") ? { webhook_id_header: "x-prop-id" } : {}),
      };
      const headers: Record<string, string> = {
        "x-prop-signature": sig,
        "x-prop-timestamp": ts,
        "x-prop-id": webhookId,
      };

      const good = await verifySignature(
        roundProfile,
        input({ body: bodyBytes, headers, url, method, nowSecs: NOW }),
      );
      expect(good, `round ${round}: ${algorithm}/${encoding}/${template}`).toEqual({
        outcome: "verified",
      });

      const mutated = new Uint8Array(bodyBytes);
      mutated[Math.floor(rand() * mutated.length)] ^= 1 << Math.floor(rand() * 8);
      const bad = await verifySignature(
        roundProfile,
        input({ body: mutated, headers, url, method, nowSecs: NOW }),
      );
      expect(bad.outcome, `round ${round} mutation must fail`).toBe("failed");
    }
  });
});
