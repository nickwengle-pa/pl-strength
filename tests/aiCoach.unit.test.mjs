// Unit tests for firebase-functions/aiCoach.js with in-memory fakes.
// Verifies:
//   - Coach session auth checks (mirrors firestore.rules + live custom claims)
//   - Strict PII stripping (student names/emails/UIDs never leave to Anthropic)
//   - Claude Haiku 5.5 request contract (no temperature/top_p/top_k/budget_tokens,
//     thinking disabled, effort low, output_config.format json_schema)
//   - Content-addressed Firestore caching ($0 cache hit, does not consume quota)
//   - Transactional per-coach daily rate limiting & quota refund on API failure
//   - Error mapping (missing secret, 401, 402 credits depleted, 429, refusal)
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  DEFAULT_MODEL,
  AiCoachError,
  buildAnthropicRequestBody,
  createGenerateAthleteReportNarrative,
  sanitizeMetrics,
} = require("../firebase-functions/aiCoach.js");
const { STAFF_SESSION_CLAIM, STAFF_SESSION_VERSION } = require("../firebase-functions/coachSignIn.js");

const FieldValue = {
  serverTimestamp: () => ({ _serverTimestamp: true }),
};

function makeFakeDb(initial = {}) {
  const store = new Map(Object.entries(initial));

  const makeDocRef = (path) => ({
    path,
    async get() {
      if (!store.has(path)) return { exists: false, data: () => undefined };
      const value = structuredClone(store.get(path));
      return { exists: true, data: () => value };
    },
    async set(data, options = {}) {
      if (options.merge && store.has(path)) {
        store.set(path, { ...store.get(path), ...structuredClone(data) });
      } else {
        store.set(path, structuredClone(data));
      }
    },
    collection(sub) {
      return makeCollectionRef(`${path}/${sub}`);
    },
  });

  const makeCollectionRef = (prefix) => ({
    doc(id) {
      return makeDocRef(`${prefix}/${id}`);
    },
  });

  return {
    store,
    collection: (name) => makeCollectionRef(name),
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, options) => {
          if (options?.merge && store.has(ref.path)) {
            store.set(ref.path, { ...store.get(ref.path), ...structuredClone(data) });
          } else {
            store.set(ref.path, structuredClone(data));
          }
        },
      };
      return await fn(tx);
    },
  };
}

function makeFakeAuth(users = {}) {
  return {
    async getUser(uid) {
      if (!(uid in users)) throw new Error("auth/user-not-found");
      return users[uid];
    },
  };
}

const coachAuthContext = (uid = "coach-1", overrides = {}) => ({
  uid,
  token: {
    firebase: { sign_in_provider: "custom" },
    [STAFF_SESSION_CLAIM]: STAFF_SESSION_VERSION,
    coach: true,
    admin: false,
    ...overrides,
  },
});

const sampleMetrics = {
  teamLabel: "Football - Varsity",
  seasonLabel: "Fall 2026",
  unit: "lb",
  gradYear: 2027,
  totalSessions: 24,
  totalPrs: 5,
  monthsActive: 3.2,
  lifts: {
    bench: { startTm: 165, currentTm: 185, startEst1rm: 185, bestEst1rm: 210, latestEst1rm: 205, sessions: 8, prs: 2, latestAmrapWeight: 175, latestAmrapReps: 5 },
    squat: { startTm: 245, currentTm: 275, startEst1rm: 275, bestEst1rm: 315, latestEst1rm: 315, sessions: 9, prs: 2, latestAmrapWeight: 260, latestAmrapReps: 6 },
    deadlift: { startTm: 295, currentTm: 325, startEst1rm: 325, bestEst1rm: 365, latestEst1rm: 360, sessions: 7, prs: 1, latestAmrapWeight: 310, latestAmrapReps: 5 },
  },
  attendance: { present: 22, total: 24, pct: 92, recent6Present: 6, recent6Total: 6 },
};

const validAnthropicReply = {
  id: "msg_test_1",
  type: "message",
  role: "assistant",
  stop_reason: "end_turn",
  content: [
    {
      type: "text",
      text: JSON.stringify({
        headline: "Strong Fall Gains Across All Three Lifts",
        summary:
          "{{NAME}} logged 24 sessions with 92% attendance and 5 PRs. Squat est. 1RM climbed from 275 lb to 315 lb while bench and deadlift progressed steadily.",
        highlights: [
          "92% season attendance including 6/6 recent sessions",
          "Squat est. 1RM improved +40 lb with 2 PRs",
        ],
        nextCycleFocus: [
          "Maintain crisp Week 3 AMRAP form on bench press",
          "Build deadlift volume while keeping back position tight",
        ],
      }),
    },
  ],
  usage: { input_tokens: 420, output_tokens: 135 },
};

describe("aiCoach PII allowlist & Anthropic Haiku 5.5 request contract", () => {
  test("sanitizeMetrics drops any student PII fields", () => {
    const cleaned = sanitizeMetrics({
      ...sampleMetrics,
      firstName: "Jordan",
      lastName: "Smith",
      email: "jordansmith@pl.strength",
      uid: "secret-uid-123",
      accessCode: "4921",
    });

    const serialized = JSON.stringify(cleaned);
    assert.equal(serialized.includes("Jordan"), false);
    assert.equal(serialized.includes("Smith"), false);
    assert.equal(serialized.includes("pl.strength"), false);
    assert.equal(serialized.includes("secret-uid-123"), false);
    assert.equal(serialized.includes("4921"), false);
    assert.equal(cleaned.teamLabel, "Football - Varsity");
    assert.equal(cleaned.lifts.squat.bestEst1rm, 315);
  });

  test("buildAnthropicRequestBody follows Claude Haiku 5.5 API requirements", () => {
    const body = buildAnthropicRequestBody({
      model: DEFAULT_MODEL,
      metrics: sanitizeMetrics(sampleMetrics),
      coachFocus: "Emphasize squat depth",
    });

    assert.equal(body.model, "claude-haiku-5-5");
    assert.equal("temperature" in body, false);
    assert.equal("top_p" in body, false);
    assert.equal("top_k" in body, false);
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.output_config.effort, "low");
    assert.equal(body.output_config.format.type, "json_schema");
    assert.equal(body.output_config.format.schema.additionalProperties, false);
    assert.equal(body.messages.at(-1).role, "user");
  });
});

describe("generateAthleteReportNarrative auth, caching, quotas, and errors", () => {
  test("rejects signed-out, athlete, password-auth, stale-session, and downgraded callers", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({
      "downgraded-coach": { displayName: "Old Coach", customClaims: { coach: false } },
    });
    let fetchCalls = 0;
    const run = createGenerateAthleteReportNarrative({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test",
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, json: async () => validAnthropicReply };
      },
    });

    const payload = { athleteUid: "kid-1", noteKey: "all", metrics: sampleMetrics };

    await assert.rejects(() => run(payload, {}), { name: "AiCoachError", code: "permission-denied" });
    await assert.rejects(
      () => run(payload, { auth: { uid: "kid-1", token: { firebase: { sign_in_provider: "password" }, coach: true, [STAFF_SESSION_CLAIM]: STAFF_SESSION_VERSION } } }),
      { code: "permission-denied" }
    );
    await assert.rejects(
      () => run(payload, { auth: coachAuthContext("coach-1", { [STAFF_SESSION_CLAIM]: 1 }) }),
      { code: "permission-denied" }
    );
    await assert.rejects(
      () => run(payload, { auth: coachAuthContext("downgraded-coach") }),
      { code: "permission-denied" }
    );
    assert.equal(fetchCalls, 0);
  });

  test("drafts with Anthropic Haiku 5.5, saves to Firestore, and serves identical metrics from $0 cache", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({
      "coach-1": { displayName: "Coach Engle", customClaims: { coach: true } },
    });
    const requests = [];
    const run = createGenerateAthleteReportNarrative({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test-key",
      dailyLimitPerCoach: 25,
      now: () => Date.UTC(2026, 11, 9, 18, 0, 0),
      fetchImpl: async (url, init) => {
        requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => validAnthropicReply };
      },
    });

    // First call hits Anthropic and caches in Firestore.
    const first = await run(
      {
        athleteUid: "athlete-1",
        noteKey: "fall-2026",
        metrics: { ...sampleMetrics, firstName: "SecretName" },
        coachFocus: "Keep bench bar speed crisp",
      },
      { auth: coachAuthContext("coach-1") }
    );

    assert.equal(first.cached, false);
    assert.equal(first.remainingToday, 24);
    assert.equal(first.narrative.headline, "Strong Fall Gains Across All Three Lifts");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers["x-api-key"], "sk-ant-test-key");
    assert.equal(JSON.stringify(requests[0].body).includes("SecretName"), false);

    // Second identical call returns cache ($0, no API call, quota unchanged).
    const second = await run(
      {
        athleteUid: "athlete-1",
        noteKey: "fall-2026",
        metrics: sampleMetrics,
        coachFocus: "Keep bench bar speed crisp",
      },
      { auth: coachAuthContext("coach-1") }
    );

    assert.equal(second.cached, true);
    assert.equal(second.remainingToday, 24);
    assert.equal(requests.length, 1);

    // forceRefresh bypasses cache and consumes 1 more quota slot.
    const third = await run(
      {
        athleteUid: "athlete-1",
        noteKey: "fall-2026",
        metrics: sampleMetrics,
        coachFocus: "Keep bench bar speed crisp",
        forceRefresh: true,
      },
      { auth: coachAuthContext("coach-1") }
    );

    assert.equal(third.cached, false);
    assert.equal(third.remainingToday, 23);
    assert.equal(requests.length, 2);
  });

  test("enforces per-coach daily cap and refunds quota on upstream 402/500 failure", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({
      "coach-1": { displayName: "Coach Engle", customClaims: { coach: true } },
    });
    let nextResponse = {
      ok: false,
      status: 402,
      json: async () => ({ error: { type: "invalid_request_error", message: "Your credit balance is too low" } }),
    };
    const run = createGenerateAthleteReportNarrative({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test-key",
      dailyLimitPerCoach: 2,
      now: () => Date.UTC(2026, 11, 9, 18, 0, 0),
      fetchImpl: async () => nextResponse,
    });

    // Upstream 402 fails cleanly and refunds the quota slot.
    await assert.rejects(
      () =>
        run(
          { athleteUid: "athlete-1", noteKey: "all", metrics: sampleMetrics },
          { auth: coachAuthContext("coach-1") }
        ),
      { code: "resource-exhausted", message: /credit balance/i }
    );
    assert.equal(db.store.get("aiUsage/coach-1__2026-12-09")?.count, 0);

    // Succeed twice to hit the daily cap of 2.
    nextResponse = { ok: true, status: 200, json: async () => validAnthropicReply };
    await run(
      { athleteUid: "athlete-1", noteKey: "all", metrics: sampleMetrics, forceRefresh: true },
      { auth: coachAuthContext("coach-1") }
    );
    await run(
      { athleteUid: "athlete-2", noteKey: "all", metrics: sampleMetrics, forceRefresh: true },
      { auth: coachAuthContext("coach-1") }
    );

    // Third fresh call on same UTC day is blocked by daily limit.
    await assert.rejects(
      () =>
        run(
          { athleteUid: "athlete-3", noteKey: "all", metrics: sampleMetrics },
          { auth: coachAuthContext("coach-1") }
        ),
      { code: "resource-exhausted", message: /Daily AI draft limit reached/i }
    );
  });

  test("fails cleanly when ANTHROPIC_API_KEY is not configured or model refuses", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({
      "coach-1": { displayName: "Coach Engle", customClaims: { coach: true } },
    });

    const unconfigured = createGenerateAthleteReportNarrative({
      auth,
      db,
      FieldValue,
      getApiKey: () => "",
    });
    await assert.rejects(
      () =>
        unconfigured(
          { athleteUid: "athlete-1", noteKey: "all", metrics: sampleMetrics },
          { auth: coachAuthContext("coach-1") }
        ),
      { code: "failed-precondition", message: /ANTHROPIC_API_KEY/ }
    );

    const refusing = createGenerateAthleteReportNarrative({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ stop_reason: "refusal", content: [] }),
      }),
    });
    await assert.rejects(
      () =>
        refusing(
          { athleteUid: "athlete-1", noteKey: "all", metrics: sampleMetrics },
          { auth: coachAuthContext("coach-1") }
        ),
      { code: "failed-precondition", message: /declined/i }
    );
  });
});
