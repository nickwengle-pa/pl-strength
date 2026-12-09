"use strict";

/**
 * Server-side AI Coach suite powered by Anthropic Claude (default: Claude Haiku 5.5).
 *
 * Includes 4 callable capabilities sharing one auth, privacy, caching, and quota core:
 *   1. generateAthleteReportNarrative — coach-editable PDF report card summary ($0 cached)
 *   2. adviseAthleteProgression       — deterministic 5/3/1 math + AI progression/deload advice ($0 cached)
 *   3. askRosterAssistant             — natural-language coach roster assistant using anonymous aliases (A01, A02…)
 *   4. athleteSessionHelper           — quick-text / voice workout log parser + grounded 5/3/1 Q&A
 *
 * Privacy (FERPA-conscious):
 *   Every input goes through a strict allowlist so student names, emails, UIDs,
 *   and passcodes NEVER leave Firebase to Anthropic. Names/aliases are restored
 *   locally in the browser.
 *
 * Dependencies are injected so every function is unit-testable with fakes.
 */

const crypto = require("node:crypto");
const {
  STAFF_SESSION_CLAIM,
  STAFF_SESSION_VERSION,
} = require("./coachSignIn");

const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MODEL = "claude-haiku-5-5";
const PROMPT_VERSION = 1;
const AI_USAGE_COLLECTION = "aiUsage";
const REPORT_NOTES_SUBCOLLECTION = "reportNotes";
const AI_INSIGHTS_SUBCOLLECTION = "aiInsights";
const DEFAULT_DAILY_LIMIT_PER_COACH = 60;
const DEFAULT_DAILY_LIMIT_PER_ATHLETE = 15;
const MAX_COACH_FOCUS_LENGTH = 160;
const MAX_HEADLINE_LENGTH = 120;
const MAX_SUMMARY_LENGTH = 700;
const MAX_BULLET_LENGTH = 220;
const MAX_BULLETS = 5;
const MAX_ROSTER_ATHLETES = 150;
const MAX_QUESTION_LENGTH = 260;

const LIFT_KEYS = ["bench", "squat", "deadlift"];
const WEEK_TARGET_REPS = { 1: 5, 2: 3, 3: 1 };

class AiCoachError extends Error {
  /**
   * @param {string} code Firebase HttpsError code
   * @param {string} message Safe user-facing message
   */
  constructor(code, message) {
    super(message);
    this.name = "AiCoachError";
    this.code = code;
  }
}

const cleanShortText = (value, maxLength) => {
  if (typeof value !== "string") return "";
  return value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strip ASCII control chars
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
};

const cleanMultilineText = (value, maxLength) => {
  if (typeof value !== "string") return "";
  return value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strip ASCII control chars
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, maxLength);
};

const sanitizeIdToken = (value, maxLength = 80) => {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, maxLength);
};

const finiteOrNull = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 10) / 10;
};

const nonNegInt = (value, max = 100000) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.floor(value)));
};

const roundToStep = (value, unit) => {
  const step = unit === "kg" ? 2.5 : 5;
  return Math.max(0, Math.round(value / step) * step);
};

const utcDayKey = (nowMs) => new Date(nowMs).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Shared Auth, Quota & Anthropic Structured-JSON Client
// ---------------------------------------------------------------------------

async function assertVerifiedCoach(auth, authContext, deniedMessage) {
  const uid = authContext?.uid;
  const token = authContext?.token;
  const isCoachSession =
    typeof uid === "string" &&
    uid.length > 0 &&
    token?.firebase?.sign_in_provider === "custom" &&
    token?.[STAFF_SESSION_CLAIM] === STAFF_SESSION_VERSION &&
    token?.coach === true;

  if (!isCoachSession) {
    throw new AiCoachError("permission-denied", deniedMessage);
  }

  let userRecord;
  try {
    userRecord = await auth.getUser(uid);
  } catch {
    throw new AiCoachError("permission-denied", deniedMessage);
  }

  const claims = userRecord?.customClaims || {};
  if (claims.coach !== true) {
    throw new AiCoachError(
      "permission-denied",
      "Your Account No Longer Has Coach Access. Sign In Again With The Coach Code."
    );
  }

  return {
    uid,
    displayName: cleanShortText(userRecord.displayName || userRecord.email || uid, 60),
    isCoach: true,
  };
}

async function resolveCallerRole(auth, authContext) {
  const uid = authContext?.uid;
  if (typeof uid !== "string" || !uid.trim()) {
    throw new AiCoachError("unauthenticated", "Sign in to use AI coaching tools.");
  }
  const token = authContext?.token;
  const looksLikeCoach =
    token?.firebase?.sign_in_provider === "custom" &&
    token?.[STAFF_SESSION_CLAIM] === STAFF_SESSION_VERSION &&
    token?.coach === true;

  if (looksLikeCoach) {
    try {
      const userRecord = await auth.getUser(uid);
      if (userRecord?.customClaims?.coach === true) {
        return {
          uid,
          isCoach: true,
          displayName: cleanShortText(userRecord.displayName || userRecord.email || uid, 60),
        };
      }
    } catch {
      // Fall through as non-coach if Auth lookup fails.
    }
  }

  return { uid, isCoach: false, displayName: "Athlete" };
}

async function reserveDailyQuota({ db, FieldValue, usageRef, uid, dayKey, dailyLimit, roleLabel }) {
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(usageRef);
    const current = snap.exists ? nonNegInt(snap.data()?.count, dailyLimit + 20) : 0;
    if (current >= dailyLimit) {
      throw new AiCoachError(
        "resource-exhausted",
        `Daily AI limit reached (${dailyLimit} ${roleLabel}/day). Try again tomorrow.`
      );
    }
    const next = current + 1;
    tx.set(
      usageRef,
      {
        uid,
        day: dayKey,
        count: next,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return next;
  });
}

async function refundDailyQuota({ db, FieldValue, usageRef, dailyLimit }) {
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(usageRef);
      if (!snap.exists) return;
      const current = nonNegInt(snap.data()?.count, dailyLimit + 20);
      if (current > 0) {
        tx.set(
          usageRef,
          { count: current - 1, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      }
    });
  } catch {
    // Best-effort quota refund on upstream failure.
  }
}

async function readUsedToday(usageRef, dailyLimit) {
  try {
    const snap = await usageRef.get();
    return snap.exists ? nonNegInt(snap.data()?.count, dailyLimit) : 0;
  } catch {
    return 0;
  }
}

function buildStructuredAnthropicRequest({
  model,
  system,
  userContent,
  schema,
  maxTokens = 700,
  effort = "low",
}) {
  return {
    model,
    max_tokens: maxTokens,
    thinking: { type: "disabled" },
    output_config: {
      effort,
      format: {
        type: "json_schema",
        schema,
      },
    },
    system,
    messages: [
      {
        role: "user",
        content: userContent,
      },
    ],
  };
}

function parseJsonFromAnthropicPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new AiCoachError("internal", "Empty response from AI service.");
  }
  if (payload.stop_reason === "refusal") {
    throw new AiCoachError(
      "failed-precondition",
      "The AI declined to respond to this request. Adjust the wording and try again."
    );
  }
  const blocks = Array.isArray(payload.content) ? payload.content : [];
  const textBlock = blocks.find(
    (block) => block && block.type === "text" && typeof block.text === "string"
  );
  if (!textBlock || !textBlock.text.trim()) {
    throw new AiCoachError("internal", "AI response did not contain text. Try again.");
  }

  const trimmed = textBlock.text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new AiCoachError("internal", "AI returned malformed JSON. Try again.");
    }
    try {
      return JSON.parse(match[0]);
    } catch {
      throw new AiCoachError("internal", "AI returned malformed JSON. Try again.");
    }
  }
}

async function callAnthropicJson({
  apiKey,
  fetchImpl,
  requestBody,
  warn = () => {},
  label = "aiCoach",
}) {
  let response;
  try {
    response = await fetchImpl(ANTHROPIC_API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(requestBody),
    });
  } catch (err) {
    warn(`${label} network failure`, { errorDetail: err?.message ?? String(err) });
    throw new AiCoachError(
      "unavailable",
      "Could not reach the AI service right now. Try again in a moment."
    );
  }

  let responseJson = null;
  try {
    responseJson = await response.json();
  } catch {
    responseJson = null;
  }

  if (!response.ok) {
    const status = response.status;
    const errType = responseJson?.error?.type || "";
    const errMsg = responseJson?.error?.message || "";
    warn(`${label} upstream error`, { status, errType });

    if (status === 401 || status === 403) {
      throw new AiCoachError(
        "failed-precondition",
        "AI API key was rejected. Ask an admin to check ANTHROPIC_API_KEY in Firebase Secret Manager."
      );
    }
    if (status === 402 || /credit|balance|billing/i.test(errMsg)) {
      throw new AiCoachError(
        "resource-exhausted",
        "Anthropic API credit balance is depleted. Check credits in the Anthropic Console."
      );
    }
    if (status === 429) {
      throw new AiCoachError(
        "resource-exhausted",
        "AI service is busy right now. Wait a few seconds and try again."
      );
    }
    throw new AiCoachError(
      "unavailable",
      "AI service returned an error. Try again in a moment."
    );
  }

  const parsed = parseJsonFromAnthropicPayload(responseJson);
  const usage = responseJson?.usage
    ? {
        inputTokens: nonNegInt(responseJson.usage.input_tokens, 1000000),
        outputTokens: nonNegInt(responseJson.usage.output_tokens, 1000000),
      }
    : undefined;

  return { parsed, usage };
}

// ---------------------------------------------------------------------------
// 1. AI Athlete Report Card Narrative
// ---------------------------------------------------------------------------

function sanitizeMetrics(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const unit = source.unit === "kg" ? "kg" : "lb";
  const teamLabel = cleanShortText(source.teamLabel, 60) || "Strength Program";
  const seasonLabel = cleanShortText(source.seasonLabel, 60) || "Current View";

  const rawGrad = Number(source.gradYear);
  const gradYear =
    Number.isFinite(rawGrad) && rawGrad >= 2020 && rawGrad <= 2045
      ? Math.floor(rawGrad)
      : null;

  const rawLifts =
    source.lifts && typeof source.lifts === "object" && !Array.isArray(source.lifts)
      ? source.lifts
      : {};

  const lifts = {};
  for (const key of LIFT_KEYS) {
    const entry =
      rawLifts[key] && typeof rawLifts[key] === "object" && !Array.isArray(rawLifts[key])
        ? rawLifts[key]
        : {};
    lifts[key] = {
      startTm: finiteOrNull(entry.startTm),
      currentTm: finiteOrNull(entry.currentTm),
      startEst1rm: finiteOrNull(entry.startEst1rm),
      bestEst1rm: finiteOrNull(entry.bestEst1rm),
      latestEst1rm: finiteOrNull(entry.latestEst1rm),
      sessions: nonNegInt(entry.sessions, 5000),
      prs: nonNegInt(entry.prs, 5000),
      latestAmrapWeight: finiteOrNull(entry.latestAmrapWeight),
      latestAmrapReps:
        typeof entry.latestAmrapReps === "number" && Number.isFinite(entry.latestAmrapReps)
          ? nonNegInt(entry.latestAmrapReps, 200)
          : null,
    };
  }

  let attendance = null;
  if (
    source.attendance &&
    typeof source.attendance === "object" &&
    !Array.isArray(source.attendance)
  ) {
    const total = nonNegInt(source.attendance.total, 1000);
    const present = Math.min(total, nonNegInt(source.attendance.present, 1000));
    const recent6Total = nonNegInt(source.attendance.recent6Total, 6);
    const recent6Present = Math.min(
      recent6Total,
      nonNegInt(source.attendance.recent6Present, 6)
    );
    attendance = {
      present,
      total,
      pct: total > 0 ? Math.round((present / total) * 100) : null,
      recent6Present,
      recent6Total,
    };
  }

  return {
    teamLabel,
    seasonLabel,
    unit,
    gradYear,
    totalSessions: nonNegInt(source.totalSessions, 10000),
    totalPrs: nonNegInt(source.totalPrs, 10000),
    monthsActive: finiteOrNull(source.monthsActive),
    lifts,
    attendance,
  };
}

function computeMetricsHash({ model, metrics, coachFocus }) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        v: PROMPT_VERSION,
        model,
        metrics,
        coachFocus,
      })
    )
    .digest("hex");
}

const NARRATIVE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["headline", "summary", "highlights", "nextCycleFocus"],
  properties: {
    headline: { type: "string" },
    summary: { type: "string" },
    highlights: {
      type: "array",
      items: { type: "string" },
    },
    nextCycleFocus: {
      type: "array",
      items: { type: "string" },
    },
  },
};

const REPORT_SYSTEM_PROMPT = [
  "You are an experienced high school strength and conditioning coach writing a brief, encouraging, data-grounded 5/3/1 progress report card summary for an athlete and their parents.",
  "Privacy rule: You are given ONLY anonymized metrics. Refer to the athlete using the exact placeholder {{NAME}} (for example: '{{NAME}} built steady momentum...') or natural phrasing, and NEVER invent a personal name.",
  "Accuracy rule: Cite ONLY numbers present in the metrics JSON. Never fabricate weights, dates, attendance counts, or PRs. If session data is sparse, encourage building consistency and mastering foundational 5/3/1 technique.",
  "Tone: Supportive, direct, high school athletic coaching voice — concrete and clear, no hype or fluff.",
  "Formatting limits:",
  "- headline: 4 to 8 words summarizing the overall trajectory.",
  "- summary: 2 to 3 crisp sentences (under 420 characters total).",
  "- highlights: 2 to 3 concise, metric-backed wins.",
  "- nextCycleFocus: 2 specific, practical priorities for the next 5/3/1 training cycle.",
].join("\n");

function buildAnthropicRequestBody({ model, metrics, coachFocus }) {
  const userLines = [
    "Draft a structured athlete report card narrative from these anonymized 5/3/1 training metrics:",
    JSON.stringify(metrics),
  ];
  if (coachFocus) {
    userLines.push(
      `Coach focus note to incorporate (do not repeat any personal names): ${coachFocus}`
    );
  }
  return buildStructuredAnthropicRequest({
    model,
    system: REPORT_SYSTEM_PROMPT,
    userContent: userLines.join("\n\n"),
    schema: NARRATIVE_JSON_SCHEMA,
    maxTokens: 700,
    effort: "low",
  });
}

function normalizeNarrativePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AiCoachError("internal", "AI returned an unreadable summary. Try again.");
  }
  const headline = cleanShortText(raw.headline, MAX_HEADLINE_LENGTH);
  const summary = cleanShortText(raw.summary, MAX_SUMMARY_LENGTH);
  const highlights = (Array.isArray(raw.highlights) ? raw.highlights : [])
    .map((item) => cleanShortText(item, MAX_BULLET_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_BULLETS);
  const nextCycleFocus = (Array.isArray(raw.nextCycleFocus) ? raw.nextCycleFocus : [])
    .map((item) => cleanShortText(item, MAX_BULLET_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_BULLETS);

  if (!headline || !summary) {
    throw new AiCoachError("internal", "AI returned an incomplete summary. Try again.");
  }

  return { headline, summary, highlights, nextCycleFocus };
}

function extractNarrativeFromAnthropicResponse(payload) {
  return normalizeNarrativePayload(parseJsonFromAnthropicPayload(payload));
}

function createGenerateAthleteReportNarrative({
  auth,
  db,
  FieldValue,
  getApiKey,
  fetchImpl = globalThis.fetch,
  model = DEFAULT_MODEL,
  dailyLimitPerCoach = DEFAULT_DAILY_LIMIT_PER_COACH,
  now = Date.now,
  warn = () => {},
}) {
  return async function generateAthleteReportNarrative(data, context = {}) {
    const coach = await assertVerifiedCoach(
      auth,
      context.auth,
      "Coach Access Is Required To Draft AI Report Summaries."
    );

    const payload = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    const athleteUid = sanitizeIdToken(payload.athleteUid, 128);
    if (!athleteUid) {
      throw new AiCoachError("invalid-argument", "Select an athlete before drafting a report.");
    }
    const noteKey = sanitizeIdToken(payload.noteKey, 80) || "all";
    const coachFocus = cleanShortText(payload.coachFocus, MAX_COACH_FOCUS_LENGTH);
    const forceRefresh = payload.forceRefresh === true;
    const metrics = sanitizeMetrics(payload.metrics);
    const resolvedModel = cleanShortText(model, 80) || DEFAULT_MODEL;
    const metricsHash = computeMetricsHash({
      model: resolvedModel,
      metrics,
      coachFocus,
    });

    const noteRef = db
      .collection("athletes")
      .doc(athleteUid)
      .collection(REPORT_NOTES_SUBCOLLECTION)
      .doc(noteKey);

    const dayKey = utcDayKey(now());
    const usageRef = db.collection(AI_USAGE_COLLECTION).doc(`${coach.uid}__${dayKey}`);

    if (!forceRefresh) {
      try {
        const existingSnap = await noteRef.get();
        if (existingSnap.exists) {
          const existing = existingSnap.data() || {};
          if (
            existing.metricsHash === metricsHash &&
            typeof existing.headline === "string" &&
            existing.headline.trim() &&
            typeof existing.summary === "string" &&
            existing.summary.trim()
          ) {
            const usedToday = await readUsedToday(usageRef, dailyLimitPerCoach);
            return {
              narrative: {
                headline: cleanShortText(existing.headline, MAX_HEADLINE_LENGTH),
                summary: cleanShortText(existing.summary, MAX_SUMMARY_LENGTH),
                highlights: Array.isArray(existing.highlights)
                  ? existing.highlights
                      .map((x) => cleanShortText(x, MAX_BULLET_LENGTH))
                      .filter(Boolean)
                  : [],
                nextCycleFocus: Array.isArray(existing.nextCycleFocus)
                  ? existing.nextCycleFocus
                      .map((x) => cleanShortText(x, MAX_BULLET_LENGTH))
                      .filter(Boolean)
                  : [],
                coachFocus: cleanShortText(existing.coachFocus, MAX_COACH_FOCUS_LENGTH),
                metricsHash,
                model: cleanShortText(existing.model, 80) || resolvedModel,
                source: existing.source === "coach" ? "coach" : "ai",
                includeInReport: existing.includeInReport !== false,
              },
              cached: true,
              remainingToday: Math.max(0, dailyLimitPerCoach - usedToday),
              dailyLimit: dailyLimitPerCoach,
            };
          }
        }
      } catch (err) {
        warn("aiCoach cache read failed; continuing", {
          errorDetail: err?.message ?? String(err),
        });
      }
    }

    const apiKey = typeof getApiKey === "function" ? String(getApiKey() || "").trim() : "";
    if (!apiKey) {
      throw new AiCoachError(
        "failed-precondition",
        "AI summaries are not configured yet. Ask an admin to set ANTHROPIC_API_KEY in Firebase Secret Manager."
      );
    }
    if (typeof fetchImpl !== "function") {
      throw new AiCoachError("internal", "Server HTTP client is unavailable.");
    }

    const nextUsedCount = await reserveDailyQuota({
      db,
      FieldValue,
      usageRef,
      uid: coach.uid,
      dayKey,
      dailyLimit: dailyLimitPerCoach,
      roleLabel: "AI drafts",
    });

    const requestBody = buildAnthropicRequestBody({
      model: resolvedModel,
      metrics,
      coachFocus,
    });

    let narrative;
    let usage;
    try {
      const result = await callAnthropicJson({
        apiKey,
        fetchImpl,
        requestBody,
        warn,
        label: "reportNarrative",
      });
      narrative = normalizeNarrativePayload(result.parsed);
      usage = result.usage;
    } catch (err) {
      await refundDailyQuota({ db, FieldValue, usageRef, dailyLimit: dailyLimitPerCoach });
      throw err;
    }

    const storedRecord = {
      headline: narrative.headline,
      summary: narrative.summary,
      highlights: narrative.highlights,
      nextCycleFocus: narrative.nextCycleFocus,
      coachFocus,
      metricsHash,
      model: resolvedModel,
      source: "ai",
      includeInReport: true,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: coach.uid,
      updatedByName: coach.displayName,
    };

    try {
      await noteRef.set(storedRecord, { merge: true });
    } catch (err) {
      warn("aiCoach cache write failed", { errorDetail: err?.message ?? String(err) });
    }

    return {
      narrative: {
        headline: narrative.headline,
        summary: narrative.summary,
        highlights: narrative.highlights,
        nextCycleFocus: narrative.nextCycleFocus,
        coachFocus,
        metricsHash,
        model: resolvedModel,
        source: "ai",
        includeInReport: true,
      },
      cached: false,
      remainingToday: Math.max(0, dailyLimitPerCoach - nextUsedCount),
      dailyLimit: dailyLimitPerCoach,
      usage,
    };
  };
}

// ---------------------------------------------------------------------------
// 2. AI Progression & Deload Advisor (Deterministic 5/3/1 Math + Claude)
// ---------------------------------------------------------------------------

function sanitizeProgressionInput(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const unit = source.unit === "kg" ? "kg" : "lb";
  const teamLabel = cleanShortText(source.teamLabel, 60) || "Strength Program";
  const rawLifts =
    source.lifts && typeof source.lifts === "object" && !Array.isArray(source.lifts)
      ? source.lifts
      : {};

  const lifts = {};
  for (const key of LIFT_KEYS) {
    const entry =
      rawLifts[key] && typeof rawLifts[key] === "object" && !Array.isArray(rawLifts[key])
        ? rawLifts[key]
        : {};
    const recentRaw = Array.isArray(entry.recentSessions) ? entry.recentSessions : [];
    const recentSessions = recentRaw.slice(0, 6).map((s) => {
      const item = s && typeof s === "object" ? s : {};
      const wk = item.week === 1 || item.week === 2 || item.week === 3 ? item.week : 1;
      return {
        week: wk,
        cycle: nonNegInt(item.cycle, 100) || 1,
        tm: finiteOrNull(item.tm),
        amrapWeight: finiteOrNull(item.amrapWeight),
        amrapReps:
          typeof item.amrapReps === "number" && Number.isFinite(item.amrapReps)
            ? nonNegInt(item.amrapReps, 200)
            : null,
        est1rm: finiteOrNull(item.est1rm),
        pr: item.pr === true,
        daysAgo:
          typeof item.daysAgo === "number" && Number.isFinite(item.daysAgo)
            ? nonNegInt(item.daysAgo, 3650)
            : null,
      };
    });
    lifts[key] = {
      currentTm: finiteOrNull(entry.currentTm),
      currentWeek:
        entry.currentWeek === 1 || entry.currentWeek === 2 || entry.currentWeek === 3
          ? entry.currentWeek
          : 1,
      currentCycle: nonNegInt(entry.currentCycle, 100) || 1,
      recentSessions,
    };
  }

  let attendanceRecent6 = null;
  if (
    source.attendance &&
    typeof source.attendance === "object" &&
    !Array.isArray(source.attendance)
  ) {
    const recent6Total = nonNegInt(source.attendance.recent6Total, 6);
    const recent6Present = Math.min(
      recent6Total,
      nonNegInt(source.attendance.recent6Present, 6)
    );
    const total = nonNegInt(source.attendance.total, 1000);
    const present = Math.min(total, nonNegInt(source.attendance.present, 1000));
    attendanceRecent6 = {
      present,
      total,
      pct: total > 0 ? Math.round((present / total) * 100) : null,
      recent6Present,
      recent6Total,
    };
  }

  const accessories = Array.isArray(source.accessories)
    ? source.accessories
        .map((item) => cleanShortText(item, 80))
        .filter(Boolean)
        .slice(0, 12)
    : [];

  return {
    unit,
    teamLabel,
    lifts,
    attendance: attendanceRecent6,
    accessories,
  };
}

/**
 * Deterministic 5/3/1 rule engine so TM suggestions are always mathematically
 * valid and grounded in standard upper (+5 lb / +2.5 kg) and lower (+10 lb / +5 kg)
 * increments or a 10% deload when AMRAP targets are repeatedly missed.
 */
function computeDeterministicProgression(input) {
  const unit = input.unit;
  const lifts = {};
  let deloadCount = 0;
  let holdCount = 0;
  let increaseCount = 0;

  for (const key of LIFT_KEYS) {
    const data = input.lifts[key];
    const currentTm = data.currentTm;
    const isLower = key === "squat" || key === "deadlift";
    const standardInc = unit === "kg" ? (isLower ? 5 : 2.5) : isLower ? 10 : 5;
    const recent = data.recentSessions || [];

    if (!currentTm || currentTm <= 0 || recent.length === 0) {
      lifts[key] = {
        action: "build_baseline",
        currentTm: currentTm ?? null,
        suggestedTm: currentTm ?? null,
        delta: 0,
        missedTargetCount: 0,
        est1rmDelta: null,
        signal: "Not enough logged sessions yet to adjust Training Max.",
      };
      continue;
    }

    const latest = recent[0];
    const oldest = recent[recent.length - 1];
    const estValues = recent
      .map((s) => s.est1rm)
      .filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
    const peakEst = estValues.length ? Math.max(...estValues) : null;
    const est1rmDelta =
      latest.est1rm && oldest.est1rm && recent.length >= 2
        ? Math.round((latest.est1rm - oldest.est1rm) * 10) / 10
        : null;

    const missedFlags = recent.map((s) => {
      const target = WEEK_TARGET_REPS[s.week] ?? 1;
      return typeof s.amrapReps === "number" && s.amrapReps < target;
    });
    const missedTargetCount = missedFlags.filter(Boolean).length;
    const latestMissed = missedFlags[0] === true;
    const prevMissed = missedFlags[1] === true;
    const sharpDrop =
      peakEst && latest.est1rm ? (peakEst - latest.est1rm) / peakEst >= 0.06 : false;
    const latestTarget = WEEK_TARGET_REPS[latest.week] ?? 1;
    const strongAmrap =
      typeof latest.amrapReps === "number" && latest.amrapReps >= latestTarget + 2;

    if ((latestMissed && prevMissed) || (latestMissed && sharpDrop)) {
      const suggestedTm = roundToStep(currentTm * 0.9, unit);
      deloadCount += 1;
      lifts[key] = {
        action: "deload",
        currentTm,
        suggestedTm,
        delta: Math.round((suggestedTm - currentTm) * 10) / 10,
        missedTargetCount,
        est1rmDelta,
        signal: "Missed AMRAP minimum targets or noticeable fatigue dip — 10% TM reset recommended.",
      };
    } else if (
      latestMissed ||
      (recent.length >= 3 && est1rmDelta !== null && est1rmDelta <= -5 && !strongAmrap)
    ) {
      holdCount += 1;
      lifts[key] = {
        action: "hold",
        currentTm,
        suggestedTm: currentTm,
        delta: 0,
        missedTargetCount,
        est1rmDelta,
        signal: "Hold current TM for another cycle to rebuild bar speed and rep quality.",
      };
    } else if (recent.length < 2 && !strongAmrap) {
      lifts[key] = {
        action: "build_baseline",
        currentTm,
        suggestedTm: currentTm,
        delta: 0,
        missedTargetCount,
        est1rmDelta,
        signal: "Complete more sessions in this cycle before increasing TM.",
      };
    } else {
      const suggestedTm = roundToStep(currentTm + standardInc, unit);
      increaseCount += 1;
      lifts[key] = {
        action: "increase",
        currentTm,
        suggestedTm,
        delta: Math.round((suggestedTm - currentTm) * 10) / 10,
        missedTargetCount,
        est1rmDelta,
        signal: strongAmrap
          ? `Strong AMRAP headroom — ready for standard +${standardInc} ${unit} cycle increase.`
          : `Meeting 5/3/1 targets — ready for standard +${standardInc} ${unit} cycle increase.`,
      };
    }
  }

  let overallStatus = "steady";
  if (deloadCount > 0) overallStatus = "deload_recommended";
  else if (holdCount > 0) overallStatus = "plateau_watch";
  else if (increaseCount >= 2) overallStatus = "progressing";

  return { overallStatus, lifts };
}

const PROGRESSION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "liftNotes", "accessoryCue"],
  properties: {
    summary: { type: "string" },
    liftNotes: {
      type: "object",
      additionalProperties: false,
      required: ["bench", "squat", "deadlift"],
      properties: {
        bench: { type: "string" },
        squat: { type: "string" },
        deadlift: { type: "string" },
      },
    },
    accessoryCue: { type: "string" },
  },
};

const PROGRESSION_SYSTEM_PROMPT = [
  "You are a high school 5/3/1 strength coach giving concise progression and deload advice.",
  "You receive anonymized recent lift sessions and a deterministic 5/3/1 rule baseline (increase, hold, deload, or build_baseline).",
  "Never contradict the deterministic suggested TM numbers — explain the coaching 'why' behind them using only the numbers provided.",
  "Never invent names or numbers. Keep each liftNote to 1 short sentence (under 150 chars), summary to 2 crisp sentences (under 320 chars), and accessoryCue to 1 practical coaching tip referencing provided accessories when relevant.",
].join("\n");

function createAdviseAthleteProgression({
  auth,
  db,
  FieldValue,
  getApiKey,
  fetchImpl = globalThis.fetch,
  model = DEFAULT_MODEL,
  dailyLimitPerCoach = DEFAULT_DAILY_LIMIT_PER_COACH,
  dailyLimitPerAthlete = DEFAULT_DAILY_LIMIT_PER_ATHLETE,
  now = Date.now,
  warn = () => {},
}) {
  return async function adviseAthleteProgression(data, context = {}) {
    const caller = await resolveCallerRole(auth, context.auth);
    const payload = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    const athleteUid = sanitizeIdToken(payload.athleteUid, 128) || caller.uid;

    if (!caller.isCoach && athleteUid !== caller.uid) {
      throw new AiCoachError(
        "permission-denied",
        "You can only request progression advice for your own account."
      );
    }

    const forceRefresh = payload.forceRefresh === true;
    const cleanInput = sanitizeProgressionInput(payload.metrics);
    const baseline = computeDeterministicProgression(cleanInput);
    const resolvedModel = cleanShortText(model, 80) || DEFAULT_MODEL;
    const metricsHash = crypto
      .createHash("sha256")
      .update(JSON.stringify({ v: PROMPT_VERSION, kind: "progression", model: resolvedModel, cleanInput }))
      .digest("hex");

    const insightRef = db
      .collection("athletes")
      .doc(athleteUid)
      .collection(AI_INSIGHTS_SUBCOLLECTION)
      .doc("progression");

    const dailyLimit = caller.isCoach ? dailyLimitPerCoach : dailyLimitPerAthlete;
    const dayKey = utcDayKey(now());
    const usageRef = db.collection(AI_USAGE_COLLECTION).doc(`${caller.uid}__${dayKey}`);

    if (!forceRefresh) {
      try {
        const snap = await insightRef.get();
        if (snap.exists) {
          const existing = snap.data() || {};
          if (existing.metricsHash === metricsHash && existing.advice?.summary) {
            const usedToday = await readUsedToday(usageRef, dailyLimit);
            return {
              advice: existing.advice,
              cached: true,
              remainingToday: Math.max(0, dailyLimit - usedToday),
              dailyLimit,
            };
          }
        }
      } catch (err) {
        warn("progression cache read failed", { errorDetail: err?.message ?? String(err) });
      }
    }

    const apiKey = typeof getApiKey === "function" ? String(getApiKey() || "").trim() : "";
    if (!apiKey) {
      throw new AiCoachError(
        "failed-precondition",
        "AI advisor is not configured yet. Ask an admin to set ANTHROPIC_API_KEY in Firebase Secret Manager."
      );
    }
    if (typeof fetchImpl !== "function") {
      throw new AiCoachError("internal", "Server HTTP client is unavailable.");
    }

    const nextUsed = await reserveDailyQuota({
      db,
      FieldValue,
      usageRef,
      uid: caller.uid,
      dayKey,
      dailyLimit,
      roleLabel: "AI checks",
    });

    const requestBody = buildStructuredAnthropicRequest({
      model: resolvedModel,
      system: PROGRESSION_SYSTEM_PROMPT,
      userContent: JSON.stringify({
        metrics: cleanInput,
        deterministicBaseline: baseline,
      }),
      schema: PROGRESSION_JSON_SCHEMA,
      maxTokens: 650,
      effort: "low",
    });

    let parsed;
    let usage;
    try {
      const res = await callAnthropicJson({
        apiKey,
        fetchImpl,
        requestBody,
        warn,
        label: "progressionAdvisor",
      });
      parsed = res.parsed;
      usage = res.usage;
    } catch (err) {
      await refundDailyQuota({ db, FieldValue, usageRef, dailyLimit });
      throw err;
    }

    const liftNotes = parsed?.liftNotes && typeof parsed.liftNotes === "object" ? parsed.liftNotes : {};
    const advice = {
      overallStatus: baseline.overallStatus,
      summary: cleanShortText(parsed?.summary, 420) || "Review each lift's target below.",
      accessoryCue: cleanShortText(parsed?.accessoryCue, 240) || "",
      unit: cleanInput.unit,
      lifts: {
        bench: {
          ...baseline.lifts.bench,
          reason: cleanShortText(liftNotes.bench, 200) || baseline.lifts.bench.signal,
        },
        squat: {
          ...baseline.lifts.squat,
          reason: cleanShortText(liftNotes.squat, 200) || baseline.lifts.squat.signal,
        },
        deadlift: {
          ...baseline.lifts.deadlift,
          reason: cleanShortText(liftNotes.deadlift, 200) || baseline.lifts.deadlift.signal,
        },
      },
      model: resolvedModel,
      metricsHash,
    };

    try {
      await insightRef.set(
        {
          metricsHash,
          advice,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: caller.uid,
        },
        { merge: true }
      );
    } catch (err) {
      warn("progression cache write failed", { errorDetail: err?.message ?? String(err) });
    }

    return {
      advice,
      cached: false,
      remainingToday: Math.max(0, dailyLimit - nextUsed),
      dailyLimit,
      usage,
    };
  };
}

// ---------------------------------------------------------------------------
// 3. Natural-Language Coach Roster Assistant (Anonymous Aliases A01, A02…)
// ---------------------------------------------------------------------------

function sanitizeRosterSnapshot(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const teamLabel = cleanShortText(source.teamLabel, 60) || "Team Roster";
  const seasonLabel = cleanShortText(source.seasonLabel, 60) || "Current Season";
  const rows = Array.isArray(source.athletes) ? source.athletes : [];

  const athletes = rows.slice(0, MAX_ROSTER_ATHLETES).map((row, idx) => {
    const r = row && typeof row === "object" ? row : {};
    const rawAlias = sanitizeIdToken(r.alias, 12);
    const alias = /^A\d{1,4}$/.test(rawAlias) ? rawAlias : `A${String(idx + 1).padStart(2, "0")}`;
    return {
      alias,
      gradYear:
        typeof r.gradYear === "number" && r.gradYear >= 2020 && r.gradYear <= 2045
          ? Math.floor(r.gradYear)
          : null,
      unit: r.unit === "kg" ? "kg" : "lb",
      week: r.week === 1 || r.week === 2 || r.week === 3 ? r.week : null,
      cycle: typeof r.cycle === "number" && Number.isFinite(r.cycle) ? nonNegInt(r.cycle, 100) : null,
      daysSinceLastLift:
        typeof r.daysSinceLastLift === "number" && Number.isFinite(r.daysSinceLastLift)
          ? nonNegInt(r.daysSinceLastLift, 3650)
          : null,
      sessions: nonNegInt(r.sessions, 5000),
      prs: nonNegInt(r.prs, 5000),
      attPct:
        typeof r.attPct === "number" && Number.isFinite(r.attPct)
          ? Math.max(0, Math.min(100, Math.round(r.attPct)))
          : null,
      attPresent:
        typeof r.attPresent === "number" && Number.isFinite(r.attPresent)
          ? nonNegInt(r.attPresent, 1000)
          : null,
      attTotal:
        typeof r.attTotal === "number" && Number.isFinite(r.attTotal)
          ? nonNegInt(r.attTotal, 1000)
          : null,
      attLast6:
        typeof r.attLast6 === "number" && Number.isFinite(r.attLast6)
          ? nonNegInt(r.attLast6, 6)
          : null,
      attLast6Total:
        typeof r.attLast6Total === "number" && Number.isFinite(r.attLast6Total)
          ? nonNegInt(r.attLast6Total, 6)
          : null,
      benchTm: finiteOrNull(r.benchTm),
      benchBest1rm: finiteOrNull(r.benchBest1rm),
      benchDelta1rm: finiteOrNull(r.benchDelta1rm),
      squatTm: finiteOrNull(r.squatTm),
      squatBest1rm: finiteOrNull(r.squatBest1rm),
      squatDelta1rm: finiteOrNull(r.squatDelta1rm),
      deadliftTm: finiteOrNull(r.deadliftTm),
      deadliftBest1rm: finiteOrNull(r.deadliftBest1rm),
      deadliftDelta1rm: finiteOrNull(r.deadliftDelta1rm),
    };
  });

  return { teamLabel, seasonLabel, athleteCount: athletes.length, athletes };
}

const ROSTER_ASSISTANT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "bullets", "referencedAliases", "draftMessage"],
  properties: {
    answer: { type: "string" },
    bullets: { type: "array", items: { type: "string" } },
    referencedAliases: { type: "array", items: { type: "string" } },
    draftMessage: { type: "string" },
  },
};

const ROSTER_ASSISTANT_SYSTEM_PROMPT = [
  "You are a concise strength and conditioning data assistant helping a high school coach analyze their roster.",
  "Privacy rule: Athletes are represented ONLY by anonymous aliases like A01, A02, A03. Whenever you mention an athlete in answer, bullets, or draftMessage, write their exact token wrapped in double braces like {{A01}} so the app can substitute their name locally. NEVER invent personal names.",
  "Accuracy rule: Base every ranking, count, and metric strictly on the provided JSON snapshot. Double-check sorting and thresholds before answering. If a field is null, state that data is not recorded rather than guessing.",
  "If the coach asks to draft a team/parent recap message, put the ready-to-send text in draftMessage (without individual student aliases unless the coach explicitly asked for top shoutouts); otherwise leave draftMessage as an empty string.",
  "Keep answer crisp (1-3 sentences) and bullets concise (up to 8 high-signal bullets).",
].join("\n");

function createAskRosterAssistant({
  auth,
  db,
  FieldValue,
  getApiKey,
  fetchImpl = globalThis.fetch,
  model = DEFAULT_MODEL,
  dailyLimitPerCoach = DEFAULT_DAILY_LIMIT_PER_COACH,
  now = Date.now,
  warn = () => {},
}) {
  return async function askRosterAssistant(data, context = {}) {
    const coach = await assertVerifiedCoach(
      auth,
      context.auth,
      "Coach Access Is Required To Use The Roster Assistant."
    );

    const payload = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    const question = cleanShortText(payload.question, MAX_QUESTION_LENGTH);
    if (!question) {
      throw new AiCoachError("invalid-argument", "Ask a question about your roster first.");
    }

    const snapshot = sanitizeRosterSnapshot(payload.snapshot);
    if (snapshot.athletes.length === 0) {
      throw new AiCoachError(
        "failed-precondition",
        "No athletes are loaded in the current roster view."
      );
    }

    const apiKey = typeof getApiKey === "function" ? String(getApiKey() || "").trim() : "";
    if (!apiKey) {
      throw new AiCoachError(
        "failed-precondition",
        "AI Coach Assistant is not configured yet. Ask an admin to set ANTHROPIC_API_KEY in Firebase Secret Manager."
      );
    }
    if (typeof fetchImpl !== "function") {
      throw new AiCoachError("internal", "Server HTTP client is unavailable.");
    }

    const dayKey = utcDayKey(now());
    const usageRef = db.collection(AI_USAGE_COLLECTION).doc(`${coach.uid}__${dayKey}`);
    const nextUsed = await reserveDailyQuota({
      db,
      FieldValue,
      usageRef,
      uid: coach.uid,
      dayKey,
      dailyLimit: dailyLimitPerCoach,
      roleLabel: "AI queries",
    });

    const resolvedModel = cleanShortText(model, 80) || DEFAULT_MODEL;
    const requestBody = buildStructuredAnthropicRequest({
      model: resolvedModel,
      system: ROSTER_ASSISTANT_SYSTEM_PROMPT,
      userContent: `Coach question: ${question}\n\nAnonymized roster snapshot JSON:\n${JSON.stringify(snapshot)}`,
      schema: ROSTER_ASSISTANT_SCHEMA,
      maxTokens: 1100,
      effort: "low",
    });

    let parsed;
    let usage;
    try {
      const res = await callAnthropicJson({
        apiKey,
        fetchImpl,
        requestBody,
        warn,
        label: "rosterAssistant",
      });
      parsed = res.parsed;
      usage = res.usage;
    } catch (err) {
      await refundDailyQuota({ db, FieldValue, usageRef, dailyLimit: dailyLimitPerCoach });
      throw err;
    }

    const validAliasSet = new Set(snapshot.athletes.map((a) => a.alias));
    const referencedAliases = Array.from(
      new Set(
        (Array.isArray(parsed?.referencedAliases) ? parsed.referencedAliases : [])
          .map((token) => cleanShortText(String(token).replace(/[{}]/g, ""), 12))
          .filter((alias) => validAliasSet.has(alias))
      )
    );

    return {
      result: {
        answer: cleanShortText(parsed?.answer, 900) || "Here is what I found on your roster.",
        bullets: (Array.isArray(parsed?.bullets) ? parsed.bullets : [])
          .map((b) => cleanShortText(b, 260))
          .filter(Boolean)
          .slice(0, 10),
        referencedAliases,
        draftMessage: cleanMultilineText(parsed?.draftMessage, 1400),
        model: resolvedModel,
      },
      remainingToday: Math.max(0, dailyLimitPerCoach - nextUsed),
      dailyLimit: dailyLimitPerCoach,
      usage,
    };
  };
}

// ---------------------------------------------------------------------------
// 4. Athlete Session Helper (Quick-Text / Voice Log Parser + Grounded 5/3/1 Q&A)
// ---------------------------------------------------------------------------

const PARSE_LOG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["lift", "amrapReps", "note", "confidence", "summary"],
  properties: {
    lift: { type: "string", enum: ["bench", "squat", "deadlift", "unchanged"] },
    amrapReps: { type: ["integer", "null"] },
    note: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    summary: { type: "string" },
  },
};

const PARSE_LOG_SYSTEM_PROMPT = [
  "You extract 5/3/1 workout log fields from an athlete's short spoken or typed sentence.",
  "Return lift ('bench', 'squat', 'deadlift', or 'unchanged' if not mentioned), amrapReps (integer 0-50 for the final AMRAP set, or null if not stated), a clean short session note (optional observations like RPE, form cue, or how it felt — strip any personal names), confidence, and a 1-sentence confirmation summary.",
  "Do not guess rep numbers that were not mentioned.",
].join("\n");

const ASK_PROGRAM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "keyTakeaway", "offTopic"],
  properties: {
    answer: { type: "string" },
    keyTakeaway: { type: "string" },
    offTopic: { type: "boolean" },
  },
};

const ASK_PROGRAM_SYSTEM_PROMPT = [
  "You are the PL Strength 5/3/1 weight-room assistant for high school athletes.",
  "Scope rule: Answer ONLY questions about the 5/3/1 lifting program, percentages, warmups, AMRAP sets, plate loading, Training Max progression, recovery habits, and the provided team program outline / accessories.",
  "Safety rule: If an athlete mentions sharp pain, dizziness, or injury, tell them to stop the lift immediately and talk to their coach or athletic trainer — never diagnose injuries.",
  "Off-topic rule: If the question is unrelated to strength training (homework, general trivia, gossip, etc.), set offTopic=true and politely redirect to weight-room topics.",
  "Keep answer clear, encouraging, and short (2-4 sentences, under 480 chars) plus a 1-line keyTakeaway.",
].join("\n");

function createAthleteSessionHelper({
  auth,
  db,
  FieldValue,
  getApiKey,
  fetchImpl = globalThis.fetch,
  model = DEFAULT_MODEL,
  dailyLimitPerCoach = DEFAULT_DAILY_LIMIT_PER_COACH,
  dailyLimitPerAthlete = DEFAULT_DAILY_LIMIT_PER_ATHLETE,
  now = Date.now,
  warn = () => {},
}) {
  return async function athleteSessionHelper(data, context = {}) {
    const caller = await resolveCallerRole(auth, context.auth);
    const payload = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    const mode = payload.mode === "ask_program" ? "ask_program" : payload.mode === "parse_log" ? "parse_log" : "";
    if (!mode) {
      throw new AiCoachError("invalid-argument", "Specify mode 'parse_log' or 'ask_program'.");
    }

    const apiKey = typeof getApiKey === "function" ? String(getApiKey() || "").trim() : "";
    if (!apiKey) {
      throw new AiCoachError(
        "failed-precondition",
        "AI helper is not configured yet. Ask a coach to set ANTHROPIC_API_KEY."
      );
    }
    if (typeof fetchImpl !== "function") {
      throw new AiCoachError("internal", "Server HTTP client is unavailable.");
    }

    const dailyLimit = caller.isCoach ? dailyLimitPerCoach : dailyLimitPerAthlete;
    const dayKey = utcDayKey(now());
    const usageRef = db.collection(AI_USAGE_COLLECTION).doc(`${caller.uid}__${dayKey}`);

    const currentLift = LIFT_KEYS.includes(payload.currentLift) ? payload.currentLift : "bench";
    const currentWeek =
      payload.currentWeek === 1 || payload.currentWeek === 2 || payload.currentWeek === 3
        ? payload.currentWeek
        : 1;
    const unit = payload.unit === "kg" ? "kg" : "lb";
    const resolvedModel = cleanShortText(model, 80) || DEFAULT_MODEL;

    if (mode === "parse_log") {
      const text = cleanShortText(payload.text, MAX_QUESTION_LENGTH);
      if (!text) {
        throw new AiCoachError("invalid-argument", "Say or type your set first (for example: 'Hit 185 for 7 on bench, felt smooth').");
      }
      const plannedAmrapWeight = finiteOrNull(payload.plannedAmrapWeight);

      const nextUsed = await reserveDailyQuota({
        db,
        FieldValue,
        usageRef,
        uid: caller.uid,
        dayKey,
        dailyLimit,
        roleLabel: "AI requests",
      });

      const requestBody = buildStructuredAnthropicRequest({
        model: resolvedModel,
        system: PARSE_LOG_SYSTEM_PROMPT,
        userContent: JSON.stringify({
          currentLift,
          currentWeek,
          unit,
          plannedAmrapWeight,
          athleteInput: text,
        }),
        schema: PARSE_LOG_SCHEMA,
        maxTokens: 320,
        effort: "low",
      });

      let parsed;
      let usage;
      try {
        const res = await callAnthropicJson({
          apiKey,
          fetchImpl,
          requestBody,
          warn,
          label: "parseQuickLog",
        });
        parsed = res.parsed;
        usage = res.usage;
      } catch (err) {
        await refundDailyQuota({ db, FieldValue, usageRef, dailyLimit });
        throw err;
      }

      const parsedLift = LIFT_KEYS.includes(parsed?.lift) ? parsed.lift : null;
      const parsedReps =
        typeof parsed?.amrapReps === "number" && Number.isFinite(parsed.amrapReps)
          ? Math.max(0, Math.min(50, Math.floor(parsed.amrapReps)))
          : null;

      return {
        mode: "parse_log",
        parsed: {
          lift: parsedLift,
          amrapReps: parsedReps,
          note: cleanShortText(parsed?.note, 180),
          confidence:
            parsed?.confidence === "high" || parsed?.confidence === "medium"
              ? parsed.confidence
              : "low",
          summary: cleanShortText(parsed?.summary, 200) || "Parsed workout note.",
        },
        remainingToday: Math.max(0, dailyLimit - nextUsed),
        dailyLimit,
        usage,
      };
    }

    // mode === "ask_program"
    const question = cleanShortText(payload.question, MAX_QUESTION_LENGTH);
    if (!question) {
      throw new AiCoachError("invalid-argument", "Type a 5/3/1 or training question first.");
    }

    const rawCtx =
      payload.programContext && typeof payload.programContext === "object"
        ? payload.programContext
        : {};
    const safeContext = {
      currentLift,
      currentWeek,
      unit,
      tm: finiteOrNull(rawCtx.tm),
      plannedAmrapWeight: finiteOrNull(rawCtx.plannedAmrapWeight),
      accessoriesForLift: Array.isArray(rawCtx.accessoriesForLift)
        ? rawCtx.accessoriesForLift.map((x) => cleanShortText(x, 80)).filter(Boolean).slice(0, 8)
        : [],
      turfWarmup: Array.isArray(rawCtx.turfWarmup)
        ? rawCtx.turfWarmup.map((x) => cleanShortText(x, 80)).filter(Boolean).slice(0, 8)
        : [],
    };

    const nextUsed = await reserveDailyQuota({
      db,
      FieldValue,
      usageRef,
      uid: caller.uid,
      dayKey,
      dailyLimit,
      roleLabel: "AI questions",
    });

    const requestBody = buildStructuredAnthropicRequest({
      model: resolvedModel,
      system: ASK_PROGRAM_SYSTEM_PROMPT,
      userContent: `Athlete question: ${question}\n\nCurrent session & program context:\n${JSON.stringify(safeContext)}`,
      schema: ASK_PROGRAM_SCHEMA,
      maxTokens: 420,
      effort: "low",
    });

    let parsed;
    let usage;
    try {
      const res = await callAnthropicJson({
        apiKey,
        fetchImpl,
        requestBody,
        warn,
        label: "askProgram",
      });
      parsed = res.parsed;
      usage = res.usage;
    } catch (err) {
      await refundDailyQuota({ db, FieldValue, usageRef, dailyLimit });
      throw err;
    }

    return {
      mode: "ask_program",
      reply: {
        answer: cleanShortText(parsed?.answer, 600) || "Check with your coach on the platform.",
        keyTakeaway: cleanShortText(parsed?.keyTakeaway, 180),
        offTopic: parsed?.offTopic === true,
      },
      remainingToday: Math.max(0, dailyLimit - nextUsed),
      dailyLimit,
      usage,
    };
  };
}

module.exports = {
  AI_INSIGHTS_SUBCOLLECTION,
  AI_USAGE_COLLECTION,
  ANTHROPIC_API_URL,
  ANTHROPIC_VERSION,
  DEFAULT_DAILY_LIMIT_PER_ATHLETE,
  DEFAULT_DAILY_LIMIT_PER_COACH,
  DEFAULT_MODEL,
  PROMPT_VERSION,
  REPORT_NOTES_SUBCOLLECTION,
  AiCoachError,
  buildAnthropicRequestBody,
  computeDeterministicProgression,
  computeMetricsHash,
  createAdviseAthleteProgression,
  createAskRosterAssistant,
  createAthleteSessionHelper,
  createGenerateAthleteReportNarrative,
  extractNarrativeFromAnthropicResponse,
  sanitizeMetrics,
  sanitizeProgressionInput,
  sanitizeRosterSnapshot,
};
