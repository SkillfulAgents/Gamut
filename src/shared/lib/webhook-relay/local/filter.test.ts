// Ported from the platform proxy (SkillfulAgents/platform, apps/proxy/src/webhooks/filter.test.ts),
// so the local relay verifies and filters exactly as the platform relay does.
/**
 * Unit suite for the CEL filter engine. The payloads here are modeled on
 * REAL captured vendor deliveries (ids/emails anonymized, structure — nested
 * objects, null-valued fields, stringified-JSON sub-fields — preserved),
 * because the whole point of the filter is surviving real vendor shapes.
 */

import { describe, it, expect } from "vitest";

import {
  validateFilterExpression,
  evaluateFilter,
  MAX_COMPREHENSION_WORK,
  filterContextFromEnvelope,
  MAX_FILTER_EXP_LENGTH,
  type FilterContext,
} from "./filter";

// ============================================================================
// Real-shaped vendor payloads
// ============================================================================

/**
 * Linear Issue-update webhook, from a real capture. Notable real-shape
 * quirks this suite depends on:
 *  - `updatedFrom` holds the PREVIOUS values of changed fields (assigneeId
 *    null → the issue was just assigned)
 *  - `descriptionData` is a STRING containing JSON (not an object)
 *  - the event kind ("Issue") also travels in the `linear-event` header
 */
const LINEAR_ISSUE_UPDATE = {
  action: "update",
  actor: {
    id: "66202dc3-7b76-4d46-b3c8-2ca332602594",
    name: "Harness User",
    email: "user@example.test",
    type: "user",
  },
  createdAt: "2026-07-07T20:45:19.092Z",
  data: {
    id: "6643e12a-fd90-424f-b69d-2aebf9080e49",
    createdAt: "2026-07-07T20:16:25.396Z",
    updatedAt: "2026-07-07T20:45:19.091Z",
    number: 365,
    title: "Allow deleting accounts from in-session view",
    priority: 0,
    sortOrder: -131015,
    slaType: "all",
    labelIds: [] as string[],
    teamId: "93e6567d-b1ed-4c1e-9b9d-25969ad85cc2",
    previousIdentifiers: [] as string[],
    creatorId: "66202dc3-7b76-4d46-b3c8-2ca332602594",
    assigneeId: "48845615-c5cb-4e8a-853b-77aa990e1151",
    stateId: "66c1a700-6476-43ca-9ec2-b779fefe72c8",
    reactionData: [] as unknown[],
    priorityLabel: "No priority",
    botActor: null,
    identifier: "HAR-365",
    url: "https://linear.example.test/issue/HAR-365",
    subscriberIds: [
      "66202dc3-7b76-4d46-b3c8-2ca332602594",
      "48845615-c5cb-4e8a-853b-77aa990e1151",
    ],
    assignee: {
      id: "48845615-c5cb-4e8a-853b-77aa990e1151",
      name: "Harness Agent",
      email: "agent@example.test",
    },
    state: {
      id: "66c1a700-6476-43ca-9ec2-b779fefe72c8",
      color: "#e2e2e2",
      name: "Todo",
      type: "unstarted",
    },
    team: { id: "93e6567d-b1ed-4c1e-9b9d-25969ad85cc2", key: "HAR", name: "Harness" },
    labels: [] as unknown[],
    description: "Currently can only rename, need to allow deleting as well.",
    descriptionData:
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Currently can only rename"}]}]}',
  },
  updatedFrom: {
    updatedAt: "2026-07-07T20:16:25.681Z",
    subscriberIds: ["66202dc3-7b76-4d46-b3c8-2ca332602594"],
    assigneeId: null,
  },
  url: "https://linear.example.test/issue/HAR-365",
  type: "Issue",
  organizationId: "cb1106f4-3d1d-410c-82d3-231e07ffcf8a",
  webhookTimestamp: 1783457119475,
  webhookId: "47197a31-ca80-45be-9697-e2ad5f5d5a0b",
};

const LINEAR_HEADERS = {
  host: "hooks.example.test",
  "user-agent": "Linear-Webhook",
  "content-type": "application/json; charset=utf-8",
  "linear-event": "Issue",
  "linear-delivery": "1a6861ec-471e-4f3b-a77c-3862a9269643",
  "linear-signature": "050f9229c7773b27fb735b86d8ef0544184717de9e4922b5f0ecd0d430b8492d",
  "linear-timestamp": "1783457119475",
};

/** GitHub "issues" webhook (docs example shape) — event kind in a header. */
const GITHUB_ISSUE_OPENED = {
  action: "opened",
  issue: {
    number: 1347,
    title: "Found a bug",
    state: "open",
    labels: [{ name: "bug" }, { name: "p1" }],
    assignee: null,
    user: { login: "octocat" },
  },
  repository: { full_name: "octocat/Hello-World", private: false },
  sender: { login: "octocat" },
};

/** Stripe event envelope (docs shape). */
const STRIPE_INVOICE_FAILED = {
  id: "evt_1NG8Du2eZvKYlo2CUI79vXWy",
  object: "event",
  api_version: "2019-02-19",
  type: "invoice.payment_failed",
  data: {
    object: { id: "in_1NG8Du2eZvKYlo2C", object: "invoice", customer: "cus_9s6XKzkNRiz8i3", amount_due: 2500 },
  },
  livemode: false,
};

/** Slack Events API app_mention callback (docs shape). */
const SLACK_APP_MENTION = {
  token: "ZZZZZZWSxiZZZ2yIvs3peJ",
  team_id: "T061EG9R6",
  api_app_id: "A0MDYCDME",
  type: "event_callback",
  event: {
    type: "app_mention",
    user: "U061F7AUR",
    text: "<@U0LAN0Z89> is it everything a river should be?",
    channel: "C0LAN2Q65",
    event_ts: "1515449522.000016",
  },
  event_id: "Ev0LAN670R",
};

function ctx(overrides: Partial<FilterContext> = {}): FilterContext {
  return {
    body: LINEAR_ISSUE_UPDATE,
    headers: LINEAR_HEADERS,
    query: {},
    method: "POST",
    verified: true,
    content_type: "application/json; charset=utf-8",
    ...overrides,
  };
}

// ============================================================================
// evaluateFilter — vendor expressions
// ============================================================================

describe("evaluateFilter · Linear (real capture shape)", () => {
  it("matches the assignee-changed predicate (has() on updatedFrom)", () => {
    expect(
      evaluateFilter(
        'headers["linear-event"] == "Issue" && body.action == "update" && has(body.updatedFrom.assigneeId)',
        ctx(),
      ),
    ).toEqual({ outcome: "passed" });
  });

  it("matches on the new assignee's email through nested objects", () => {
    expect(
      evaluateFilter(
        'has(body.data.assignee) && body.data.assignee.email == "agent@example.test"',
        ctx(),
      ),
    ).toEqual({ outcome: "passed" });
  });

  it("filters out creates when the predicate wants updates only", () => {
    expect(
      evaluateFilter('body.action == "create"', ctx()),
    ).toEqual({ outcome: "filtered" });
  });

  it("compares JSON doubles against CEL int literals (body.data.number)", () => {
    expect(evaluateFilter("body.data.number == 365", ctx())).toEqual({ outcome: "passed" });
    expect(evaluateFilter("body.data.number > 400", ctx())).toEqual({ outcome: "filtered" });
  });

  it("reads null-valued fields (previous assignee was null)", () => {
    expect(
      evaluateFilter("body.updatedFrom.assigneeId == null", ctx()),
    ).toEqual({ outcome: "passed" });
  });

  it("handles list membership on state type", () => {
    expect(
      evaluateFilter('body.data.state.type in ["unstarted", "started"]', ctx()),
    ).toEqual({ outcome: "passed" });
  });

  it("errors (fail-open) on unguarded missing fields, naming the key", () => {
    const result = evaluateFilter('body.data.parent.id == "x"', ctx());
    expect(result.outcome).toBe("error");
    expect(result.outcome === "error" && result.error).toContain("parent");
  });

  it("guards the same missing field cleanly with has()", () => {
    expect(
      evaluateFilter('has(body.data.parent) && body.data.parent.id == "x"', ctx()),
    ).toEqual({ outcome: "filtered" });
  });

  it("treats stringified-JSON sub-fields as strings (descriptionData)", () => {
    expect(
      evaluateFilter('body.data.descriptionData.contains("paragraph")', ctx()),
    ).toEqual({ outcome: "passed" });
  });
});

describe("evaluateFilter · GitHub (event kind in header)", () => {
  const github = ctx({
    body: GITHUB_ISSUE_OPENED,
    headers: {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
    },
    verified: false,
  });

  it("passes issues/opened via header + body", () => {
    expect(
      evaluateFilter('headers["x-github-event"] == "issues" && body.action == "opened"', github),
    ).toEqual({ outcome: "passed" });
  });

  it("filters other event kinds via the header", () => {
    expect(
      evaluateFilter(
        'headers["x-github-event"] == "push"',
        github,
      ),
    ).toEqual({ outcome: "filtered" });
  });

  it("matches label names with exists()", () => {
    expect(
      evaluateFilter('body.issue.labels.exists(l, l.name == "bug")', github),
    ).toEqual({ outcome: "passed" });
  });

  it("errors (fail-open) on a missing header key without an `in` guard", () => {
    const result = evaluateFilter('headers["x-hub-signature-256"] == "sha256=x"', github);
    expect(result.outcome).toBe("error");
  });

  it("guards missing headers with `in`", () => {
    expect(
      evaluateFilter('"x-hub-signature-256" in headers && headers["x-hub-signature-256"] != ""', github),
    ).toEqual({ outcome: "filtered" });
  });

  it("null assignee compares cleanly", () => {
    expect(evaluateFilter("body.issue.assignee == null", github)).toEqual({ outcome: "passed" });
  });
});

describe("evaluateFilter · Stripe / Slack / misc vendors", () => {
  it("Stripe: event-type predicate", () => {
    const stripe = ctx({ body: STRIPE_INVOICE_FAILED, headers: { "content-type": "application/json" } });
    expect(evaluateFilter('body.type == "invoice.payment_failed"', stripe)).toEqual({ outcome: "passed" });
    expect(evaluateFilter('body.type.startsWith("invoice.")', stripe)).toEqual({ outcome: "passed" });
    expect(evaluateFilter('body.type == "payment_intent.succeeded"', stripe)).toEqual({ outcome: "filtered" });
  });

  it("Stripe: amount thresholds on nested data", () => {
    const stripe = ctx({ body: STRIPE_INVOICE_FAILED });
    expect(evaluateFilter("body.data.object.amount_due >= 1000", stripe)).toEqual({ outcome: "passed" });
  });

  it("Slack: app_mention events only", () => {
    const slack = ctx({ body: SLACK_APP_MENTION, verified: true });
    expect(
      evaluateFilter('body.type == "event_callback" && body.event.type == "app_mention"', slack),
    ).toEqual({ outcome: "passed" });
    expect(evaluateFilter('body.event.type == "message"', slack)).toEqual({ outcome: "filtered" });
  });

  it("Shopify: topic header filtering", () => {
    const shopify = ctx({
      body: { id: 820982911946, email: "jon@example.test", total_price: "11.00" },
      headers: { "x-shopify-topic": "orders/create", "x-shopify-shop-domain": "harness.myshopify.com" },
    });
    expect(evaluateFilter('headers["x-shopify-topic"] == "orders/create"', shopify)).toEqual({
      outcome: "passed",
    });
    expect(evaluateFilter('headers["x-shopify-topic"].startsWith("orders/")', shopify)).toEqual({
      outcome: "passed",
    });
  });

  it("verified is a first-class context variable", () => {
    expect(evaluateFilter("verified", ctx({ verified: true }))).toEqual({ outcome: "passed" });
    expect(evaluateFilter("verified", ctx({ verified: false }))).toEqual({ outcome: "filtered" });
  });

  it("query params participate", () => {
    expect(
      evaluateFilter('query.env == "prod"', ctx({ query: { env: "prod" } })),
    ).toEqual({ outcome: "passed" });
  });
});

describe("evaluateFilter · failure modes (all fail open)", () => {
  it("non-boolean result reports the CEL type", () => {
    const result = evaluateFilter("body.action", ctx());
    expect(result).toEqual({ outcome: "error", error: "filter returned string instead of a boolean" });
  });

  it("null body (non-JSON delivery) errors instead of guessing", () => {
    const result = evaluateFilter('body.action == "update"', ctx({ body: null }));
    expect(result.outcome).toBe("error");
  });

  it("blocks nested comprehensions at eval time — fail open without iterating", () => {
    const result = evaluateFilter("body.a.exists(x, body.a.exists(y, y == x))", {
      body: { a: [1, 2, 3] },
      headers: {},
      query: {},
      method: "POST",
      verified: true,
      content_type: "application/json",
    });
    expect(result.outcome).toBe("error");
    expect(result.outcome === "error" && result.error).toContain("cannot be nested");
  });

  it("fails open when comprehension work over the body exceeds the budget", () => {
    const ctx = (body: unknown): FilterContext => ({
      body,
      headers: {},
      query: {},
      method: "POST",
      verified: true,
      content_type: "application/json",
    });
    // One comprehension step can scan the whole body: O(list x body) without nesting.
    const longList = ctx({ a: Array.from({ length: 4000 }, (_, i) => i), b: [-1] });
    const listScan = evaluateFilter("body.a.exists(x, x in body.b)", longList);
    expect(listScan.outcome).toBe("error");
    expect(listScan.outcome === "error" && listScan.error).toContain("too large");

    const longString = ctx({ a: Array.from({ length: 100 }, (_, i) => i), s: "a".repeat(MAX_COMPREHENSION_WORK) });
    expect(evaluateFilter('body.a.exists(x, body.s.contains("ab"))', longString).outcome).toBe("error");

    // Without a comprehension the same bodies stay linear and evaluate normally.
    expect(evaluateFilter("-1 in body.b", longList).outcome).toBe("passed");
    expect(evaluateFilter('body.s.contains("ab")', longString).outcome).toBe("filtered");
  });

  it("still evaluates comprehensions over a real-sized payload", () => {
    const result = evaluateFilter('body.labels.exists(l, l.name == "bug")', {
      body: {
        labels: Array.from({ length: 50 }, (_, i) => ({ name: i === 49 ? "bug" : `label-${i}` })),
        description: "x".repeat(20_000),
      },
      headers: {},
      query: {},
      method: "POST",
      verified: true,
      content_type: "application/json",
    });
    expect(result.outcome).toBe("passed");
  });

  it("blocks matches() at eval time — fail open, never the backtracking regex engine", () => {
    // CEL-spec regexes are linear-time RE2; this engine delegates to JS
    // RegExp, so an attacker-crafted body against an innocent pattern like
    // (a+)+$ would burn unbounded Worker CPU. Stored expressions that
    // somehow carry matches() must fail OPEN without evaluating it.
    for (const expression of [
      'body.data.title.matches("(a+)+$")',
      'matches(body.data.title, "(a+)+$")',
      'body.action == "update" && body.data.title.matches("[Dd]elet")',
    ]) {
      const result = evaluateFilter(expression, ctx());
      expect(result.outcome, expression).toBe("error");
      expect(result.outcome === "error" && result.error).toContain("matches()");
    }
  });

  it("never throws on adversarial JSON keys (__proto__/constructor via JSON.parse)", () => {
    // JSON.parse creates OWN properties for these names (no prototype
    // pollution) — build the bodies exactly the way ingest does.
    const protoKey = ctx({ body: JSON.parse('{"__proto__": {"hax": true}, "a": {"b": 1}}') });
    expect(evaluateFilter("has(body.a)", protoKey)).toEqual({ outcome: "passed" });
    // An own "constructor" key defeats the evaluator's plain-object check —
    // pinned as a fail-OPEN error (delivered unfiltered), never a throw.
    const constructorKey = ctx({ body: JSON.parse('{"constructor": "x", "a": 1}') });
    const result = evaluateFilter("has(body.a)", constructorKey);
    expect(result.outcome).toBe("error");
  });
});

// ============================================================================
// validateFilterExpression — the write boundary
// ============================================================================

describe("validateFilterExpression", () => {
  it("accepts a realistic predicate and trims it", () => {
    const result = validateFilterExpression('  body.action == "update"  ');
    expect(result).toEqual({ ok: true, expression: 'body.action == "update"' });
  });

  it("rejects non-strings and empties", () => {
    expect(validateFilterExpression(42).ok).toBe(false);
    expect(validateFilterExpression({ exp: "x" }).ok).toBe(false);
    expect(validateFilterExpression("").ok).toBe(false);
    expect(validateFilterExpression("   ").ok).toBe(false);
  });

  it("rejects expressions over the length cap", () => {
    const long = `body.a == "${"x".repeat(MAX_FILTER_EXP_LENGTH)}"`;
    const result = validateFilterExpression(long);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(String(MAX_FILTER_EXP_LENGTH));
  });

  it("rejects syntax errors with the parser message", () => {
    for (const bad of ["body.action ==", "body..x", "1 +", "&& body.a"]) {
      const result = validateFilterExpression(bad);
      expect(result.ok, bad).toBe(false);
      expect(!result.ok && result.error).toContain("invalid CEL expression");
    }
  });

  it("rejects expressions that statically can't be boolean", () => {
    for (const nonBool of ['"just a string"', "1 + 2", '["a", "b"]']) {
      const result = validateFilterExpression(nonBool);
      expect(result.ok, nonBool).toBe(false);
      expect(!result.ok && result.error).toContain("boolean");
    }
  });

  it("rejects a comprehension nested inside another (polynomial eval guard)", () => {
    for (const exp of [
      "body.a.exists(x, body.b.exists(y, y == x))",
      "body.a.all(x, body.a.all(y, body.a.all(z, x == y && y == z)))",
      "body.items.filter(i, i.tags.map(t, t.name).size() > 0).size() > 0",
    ]) {
      const result = validateFilterExpression(exp);
      expect(result.ok, exp).toBe(false);
      expect(!result.ok && result.error).toContain("cannot be nested");
    }
  });

  it("keeps single and chained comprehensions", () => {
    for (const exp of [
      'body.labels.exists(l, l.name == "bug")',
      "body.items.map(i, i.price).all(p, p > 0)",
      'body.a.exists(x, x == "a") && body.b.all(y, y != "b")',
    ]) {
      expect(validateFilterExpression(exp).ok, exp).toBe(true);
    }
  });

  it("rejects matches() in both method and function form (ReDoS guard)", () => {
    for (const expression of [
      'body.data.title.matches("(a+)+$")',
      'matches(body.data.title, "x")',
      'has(body.data) && body.data.title.matches("[Dd]elet")',
    ]) {
      const result = validateFilterExpression(expression);
      expect(result.ok, expression).toBe(false);
      expect(!result.ok && result.error).toContain("matches()");
      expect(!result.ok && result.error).toContain("contains()");
    }
    // Field/variable names that merely LOOK like the function stay legal.
    expect(validateFilterExpression('body.matches == "yes"').ok).toBe(true);
  });

  it("accepts dyn-typed expressions (can't be proven non-boolean)", () => {
    // body.action is dyn at check time — only eval can catch this one, where
    // it fails open. Pinned so the two layers' division of labor is explicit.
    expect(validateFilterExpression("body.action").ok).toBe(true);
  });

  it("accepts the full vendor-example gallery", () => {
    const gallery = [
      'headers["linear-event"] == "Issue" && body.action == "update" && has(body.updatedFrom.assigneeId)',
      'headers["x-github-event"] == "issues" && body.action == "opened"',
      'body.type == "invoice.payment_failed"',
      'body.type == "event_callback" && body.event.type == "app_mention"',
      'headers["x-shopify-topic"] == "orders/create"',
      'verified && body.data.object.amount_due >= 1000',
      'body.issue.labels.exists(l, l.name == "bug")',
      '"x-custom-header" in headers && headers["x-custom-header"] == "yes"',
    ];
    for (const expression of gallery) {
      expect(validateFilterExpression(expression), expression).toEqual({ ok: true, expression });
    }
  });
});

// ============================================================================
// filterContextFromEnvelope — stored envelope → eval context
// ============================================================================

describe("filterContextFromEnvelope", () => {
  const eventEnvelope = {
    kind: "event",
    verified: true,
    method: "POST",
    url: "https://hooks.example.test/v1/hooks/whep_x",
    query: { env: "prod" },
    headers: LINEAR_HEADERS,
    content_type: "application/json; charset=utf-8",
    body: JSON.stringify(LINEAR_ISSUE_UPDATE),
    body_encoding: "utf8",
    received_at: "2026-07-07T20:45:19.731Z",
  };

  it("rebuilds a full context from a stored event envelope", () => {
    const context = filterContextFromEnvelope(eventEnvelope);
    expect(context).not.toBeNull();
    expect(context!.verified).toBe(true);
    expect(context!.method).toBe("POST");
    expect(context!.query).toEqual({ env: "prod" });
    expect(context!.headers["linear-event"]).toBe("Issue");
    expect((context!.body as typeof LINEAR_ISSUE_UPDATE).action).toBe("update");
  });

  it("round-trips: the same expression verdict as live ingest", () => {
    const context = filterContextFromEnvelope(eventEnvelope)!;
    expect(
      evaluateFilter('body.action == "update" && has(body.updatedFrom.assigneeId)', context),
    ).toEqual({ outcome: "passed" });
  });

  it("non-JSON utf8 bodies become body:null", () => {
    const context = filterContextFromEnvelope({ ...eventEnvelope, body: "payload=not-json" });
    expect(context!.body).toBeNull();
  });

  it("base64 (binary) bodies become body:null", () => {
    const context = filterContextFromEnvelope({
      ...eventEnvelope,
      body: "iVBORw0KGgo=",
      body_encoding: "base64",
    });
    expect(context!.body).toBeNull();
  });

  it("handshake and scrubbed envelopes yield no context", () => {
    expect(
      filterContextFromEnvelope({ ...eventEnvelope, kind: "handshake", handshake_type: "dropbox_challenge" }),
    ).toBeNull();
    expect(filterContextFromEnvelope({ kind: "scrubbed", filter: { outcome: "filtered" } })).toBeNull();
    expect(filterContextFromEnvelope(null)).toBeNull();
    expect(filterContextFromEnvelope("garbage")).toBeNull();
  });

  it("drops non-string header/query values instead of crashing", () => {
    const context = filterContextFromEnvelope({
      ...eventEnvelope,
      headers: { good: "yes", bad: 42, worse: { nested: true } },
      query: { ok: "1", broken: ["a"] },
    });
    expect(context!.headers).toEqual({ good: "yes" });
    expect(context!.query).toEqual({ ok: "1" });
  });
});
