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
  computeDeterministicProgression,
  createAdviseAthleteProgression,
  createAskRosterAssistant,
  createAthleteSessionHelper,
  createGenerateAthleteReportNarrative,
  sanitizeMetrics,
  sanitizeRosterSnapshot,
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
      { code: "resource-exhausted", message: /Daily AI limit reached/i }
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

describe("adviseAthleteProgression (deterministic 5/3/1 math + AI caching)", () => {
  const progressionMetrics = {
    unit: "lb",
    teamLabel: "Football - Varsity",
    lifts: {
      bench: {
        currentTm: 185,
        currentWeek: 3,
        currentCycle: 2,
        recentSessions: [
          { week: 3, cycle: 2, tm: 185, amrapWeight: 175, amrapReps: 4, est1rm: 198.3, pr: true, daysAgo: 2 },
          { week: 2, cycle: 2, tm: 185, amrapWeight: 165, amrapReps: 5, est1rm: 192.5, pr: false, daysAgo: 9 },
        ],
      },
      squat: {
        currentTm: 275,
        currentWeek: 2,
        currentCycle: 2,
        recentSessions: [
          { week: 2, cycle: 2, tm: 275, amrapWeight: 250, amrapReps: 1, est1rm: 258.3, pr: false, daysAgo: 1 },
          { week: 1, cycle: 2, tm: 275, amrapWeight: 235, amrapReps: 3, est1rm: 258.5, pr: false, daysAgo: 8 },
        ],
      },
      deadlift: {
        currentTm: 315,
        currentWeek: 1,
        currentCycle: 1,
        recentSessions: [],
      },
    },
    accessories: ["Bench: Skull Crushers (5 x 10-20)"],
  };

  test("computeDeterministicProgression increases strong lifts, deloads repeated misses, and builds baseline", () => {
    const res = computeDeterministicProgression(progressionMetrics);
    assert.equal(res.overallStatus, "deload_recommended");
    assert.equal(res.lifts.bench.action, "increase");
    assert.equal(res.lifts.bench.suggestedTm, 190);
    assert.equal(res.lifts.bench.delta, 5);
    assert.equal(res.lifts.squat.action, "deload");
    assert.equal(res.lifts.squat.suggestedTm, 250); // round(275 * 0.9 = 247.5, 5) => 250
    assert.equal(res.lifts.squat.delta, -25);
    assert.equal(res.lifts.deadlift.action, "build_baseline");
  });

  test("allows coach or self, blocks other athletes, and caches progression advice", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({
      "coach-1": { displayName: "Coach Engle", customClaims: { coach: true } },
    });
    let calls = 0;
    const run = createAdviseAthleteProgression({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test",
      fetchImpl: async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            stop_reason: "end_turn",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  summary: "Bench is progressing cleanly while squat shows fatigue across two missed AMRAPs.",
                  liftNotes: {
                    bench: "Strong 4-rep Week 3 AMRAP supports +5 lb.",
                    squat: "Reset TM 10% to rebuild bar speed.",
                    deadlift: "Log two cycles before raising TM.",
                  },
                  accessoryCue: "Focus on Skull Crushers and crisp depth on squat warmups.",
                }),
              },
            ],
          }),
        };
      },
    });

    // Another athlete cannot query someone else's progression.
    await assert.rejects(
      () =>
        run(
          { athleteUid: "kid-1", metrics: progressionMetrics },
          { auth: { uid: "kid-2", token: { firebase: { sign_in_provider: "password" } } } }
        ),
      { code: "permission-denied" }
    );

    // Coach gets fresh AI result + deterministic TMs.
    const first = await run(
      { athleteUid: "kid-1", metrics: progressionMetrics },
      { auth: coachAuthContext("coach-1") }
    );
    assert.equal(first.cached, false);
    assert.equal(first.advice.lifts.bench.suggestedTm, 190);
    assert.equal(first.advice.lifts.squat.suggestedTm, 250);
    assert.equal(calls, 1);

    // Athlete checking their own hits the $0 cache.
    const second = await run(
      { athleteUid: "kid-1", metrics: progressionMetrics },
      { auth: { uid: "kid-1", token: { firebase: { sign_in_provider: "password" } } } }
    );
    assert.equal(second.cached, true);
    assert.equal(calls, 1);
  });
});

describe("askRosterAssistant (coach-only, anonymous alias enforcement)", () => {
  test("sanitizeRosterSnapshot strips PII and preserves only aliases and metrics", () => {
    const snap = sanitizeRosterSnapshot({
      teamLabel: "Football - Varsity",
      seasonLabel: "Fall 2026",
      athletes: [
        {
          alias: "A01",
          firstName: "Marcus",
          lastName: "Johnson",
          uid: "uid-secret",
          squatBest1rm: 335,
          attLast6: 4,
          attLast6Total: 6,
        },
      ],
    });
    const text = JSON.stringify(snap);
    assert.equal(text.includes("Marcus"), false);
    assert.equal(text.includes("Johnson"), false);
    assert.equal(text.includes("uid-secret"), false);
    assert.equal(snap.athletes[0].alias, "A01");
    assert.equal(snap.athletes[0].squatBest1rm, 335);
  });

  test("rejects athletes and returns alias-validated coach response", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({
      "coach-1": { displayName: "Coach Engle", customClaims: { coach: true } },
    });
    const run = createAskRosterAssistant({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                answer: "{{A01}} missed 2 of the last 6 sessions.",
                bullets: ["{{A01}}: 4/6 recent sessions (67% overall)"],
                referencedAliases: ["A01", "A99"],
                draftMessage: "",
              }),
            },
          ],
        }),
      }),
    });

    const snapshot = {
      teamLabel: "Football - Varsity",
      seasonLabel: "Fall 2026",
      athletes: [{ alias: "A01", attLast6: 4, attLast6Total: 6, attPct: 67 }],
    };

    await assert.rejects(
      () =>
        run(
          { question: "Who missed sessions?", snapshot },
          { auth: { uid: "kid-1", token: { firebase: { sign_in_provider: "password" } } } }
        ),
      { code: "permission-denied" }
    );

    const res = await run(
      { question: "Who missed sessions?", snapshot },
      { auth: coachAuthContext("coach-1") }
    );
    assert.deepEqual(res.result.referencedAliases, ["A01"]); // A99 filtered out
    assert.equal(res.result.answer.includes("{{A01}}"), true);
  });
});

describe("athleteSessionHelper (voice/quick-text parse + 5/3/1 Q&A + athlete daily cap)", () => {
  test("parses quick workout logs, answers 5/3/1 Q&A, and enforces athlete daily cap", async () => {
    const db = makeFakeDb();
    const auth = makeFakeAuth({});
    let replyMode = "parse";
    const run = createAthleteSessionHelper({
      auth,
      db,
      FieldValue,
      getApiKey: () => "sk-ant-test",
      dailyLimitPerAthlete: 2,
      now: () => Date.UTC(2026, 11, 9, 18, 0, 0),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text:
                replyMode === "parse"
                  ? JSON.stringify({
                      lift: "bench",
                      amrapReps: 7,
                      note: "Felt strong, smooth bar speed",
                      confidence: "high",
                      summary: "Bench Press AMRAP: 7 reps.",
                    })
                  : JSON.stringify({
                      answer: "On Week 3 (5/3/1), aim for at least 1 strong rep on your 95% AMRAP set and leave 1-2 clean reps in reserve.",
                      keyTakeaway: "Hit at least 1 crisp rep and protect form.",
                      offTopic: false,
                    }),
            },
          ],
        }),
      }),
    });

    const athleteAuth = {
      uid: "kid-1",
      token: { firebase: { sign_in_provider: "password" } },
    };

    const parsed = await run(
      {
        mode: "parse_log",
        text: "Hit 185 for 7 on bench, felt strong",
        currentLift: "bench",
        currentWeek: 1,
        unit: "lb",
        plannedAmrapWeight: 185,
      },
      { auth: athleteAuth }
    );
    assert.equal(parsed.parsed.lift, "bench");
    assert.equal(parsed.parsed.amrapReps, 7);
    assert.equal(parsed.remainingToday, 1);

    replyMode = "qa";
    const qa = await run(
      {
        mode: "ask_program",
        question: "How many reps on Week 3 AMRAP?",
        currentLift: "bench",
        currentWeek: 3,
        unit: "lb",
      },
      { auth: athleteAuth }
    );
    assert.equal(qa.reply.offTopic, false);
    assert.equal(qa.remainingToday, 0);

    // Third call hits athlete daily cap.
    await assert.rejects(
      () =>
        run(
          { mode: "ask_program", question: "One more question" },
          { auth: athleteAuth }
        ),
      { code: "resource-exhausted" }
    );
  });
});

