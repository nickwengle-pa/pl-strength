"use strict";

/**
 * Server-side AI Coach utilities powered by Anthropic Claude Haiku 5.5.
 *
 * Designed for a $5 prepaid school budget:
 *   1. Verified coach/admin session required (same staffSession custom-claim
 *      check as firestore.rules & manageStaffCodes).
 *   2. Strict PII allowlist: student names, emails, UIDs, and passcodes are
 *      NEVER sent to Anthropic. Claude writes with the placeholder `{{NAME}}`
 *      and the browser substitutes the student's first name locally.
 *   3. Content-addressed Firestore cache: requesting a narrative for the same
 *      metrics + focus returns the saved note at $0 without hitting the API.
 *   4. Per-coach daily quota enforced transactionally in server-only
 *      `aiUsage/{coachUid}__{YYYY-MM-DD}`.
 *
 * Dependencies are injected so the entire module is unit-testable with fakes.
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
const DEFAULT_DAILY_LIMIT_PER_COACH = 25;
const MAX_COACH_FOCUS_LENGTH = 160;
const MAX_HEADLINE_LENGTH = 120;
const MAX_SUMMARY_LENGTH = 700;
const MAX_BULLET_LENGTH = 200;
const MAX_BULLETS = 4;

const LIFT_KEYS = ["bench", "squat", "deadlift"];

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
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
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

/**
 * Strictly allowlists numeric & categorical training metrics so no student
 * PII (name, email, uid, passcode) can ever leave Firebase to an LLM provider.
 */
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

function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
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
    userLines.push(`Coach focus note to incorporate (do not repeat any personal names): ${coachFocus}`);
  }

  return {
    model,
    max_tokens: 700,
    thinking: { type: "disabled" },
    output_config: {
      effort: "low",
      format: {
        type: "json_schema",
        schema: NARRATIVE_JSON_SCHEMA,
      },
    },
    system: REPORT_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: userLines.join("\n\n"),
      },
    ],
  };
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

  return {
    headline,
    summary,
    highlights,
    nextCycleFocus,
  };
}

function extractNarrativeFromAnthropicResponse(payload) {
  if (!payload || typeof payload !== "object") {
    throw new AiCoachError("internal", "Empty response from AI service.");
  }
  if (payload.stop_reason === "refusal") {
    throw new AiCoachError(
      "failed-precondition",
      "The AI declined to draft this summary. Adjust the coach focus note and try again."
    );
  }
  const blocks = Array.isArray(payload.content) ? payload.content : [];
  const textBlock = blocks.find(
    (block) => block && block.type === "text" && typeof block.text === "string"
  );
  if (!textBlock || !textBlock.text.trim()) {
    throw new AiCoachError("internal", "AI response did not contain text. Try again.");
  }

  let parsed;
  const trimmed = textBlock.text.trim();
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Defensive fallback if wrapped in a markdown fence.
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new AiCoachError("internal", "AI returned malformed JSON. Try again.");
    }
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      throw new AiCoachError("internal", "AI returned malformed JSON. Try again.");
    }
  }
  return normalizeNarrativePayload(parsed);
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
  const assertVerifiedCoach = async (authContext) => {
    const uid = authContext?.uid;
    const token = authContext?.token;
    const isCoachSession =
      typeof uid === "string" &&
      uid.length > 0 &&
      token?.firebase?.sign_in_provider === "custom" &&
      token?.[STAFF_SESSION_CLAIM] === STAFF_SESSION_VERSION &&
      token?.coach === true;

    if (!isCoachSession) {
      throw new AiCoachError(
        "permission-denied",
        "Coach Access Is Required To Draft AI Report Summaries."
      );
    }

    let userRecord;
    try {
      userRecord = await auth.getUser(uid);
    } catch {
      throw new AiCoachError(
        "permission-denied",
        "Coach Access Is Required To Draft AI Report Summaries."
      );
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
    };
  };

  return async function generateAthleteReportNarrative(data, context = {}) {
    const coach = await assertVerifiedCoach(context.auth);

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

    // 1. Check content-addressed cache first ($0 hit, does not consume daily quota).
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
            let usedToday = 0;
            try {
              const usageSnap = await usageRef.get();
              usedToday = usageSnap.exists ? nonNegInt(usageSnap.data()?.count, dailyLimitPerCoach) : 0;
            } catch {
              usedToday = 0;
            }
            return {
              narrative: {
                headline: cleanShortText(existing.headline, MAX_HEADLINE_LENGTH),
                summary: cleanShortText(existing.summary, MAX_SUMMARY_LENGTH),
                highlights: Array.isArray(existing.highlights)
                  ? existing.highlights.map((x) => cleanShortText(x, MAX_BULLET_LENGTH)).filter(Boolean)
                  : [],
                nextCycleFocus: Array.isArray(existing.nextCycleFocus)
                  ? existing.nextCycleFocus.map((x) => cleanShortText(x, MAX_BULLET_LENGTH)).filter(Boolean)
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

    // 2. Verify API key is configured before reserving quota.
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

    // 3. Reserve 1 daily call atomically so runaway loops cannot drain credits.
    const nextUsedCount = await db.runTransaction(async (tx) => {
      const snap = await tx.get(usageRef);
      const current = snap.exists ? nonNegInt(snap.data()?.count, dailyLimitPerCoach + 10) : 0;
      if (current >= dailyLimitPerCoach) {
        throw new AiCoachError(
          "resource-exhausted",
          `Daily AI draft limit reached (${dailyLimitPerCoach} drafts/day). You can still edit notes manually or try again tomorrow.`
        );
      }
      const next = current + 1;
      tx.set(
        usageRef,
        {
          uid: coach.uid,
          day: dayKey,
          count: next,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return next;
    });

    const refundQuota = async () => {
      try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(usageRef);
          if (!snap.exists) return;
          const current = nonNegInt(snap.data()?.count, dailyLimitPerCoach + 10);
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
    };

    // 4. Call Anthropic Claude Haiku 5.5 with anonymized metrics only.
    const requestBody = buildAnthropicRequestBody({
      model: resolvedModel,
      metrics,
      coachFocus,
    });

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
      await refundQuota();
      warn("aiCoach network failure", { errorDetail: err?.message ?? String(err) });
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
      await refundQuota();
      const status = response.status;
      const errType = responseJson?.error?.type || "";
      const errMsg = responseJson?.error?.message || "";
      warn("aiCoach upstream error", { status, errType });

      if (status === 401 || status === 403) {
        throw new AiCoachError(
          "failed-precondition",
          "AI API key was rejected. Ask an admin to check ANTHROPIC_API_KEY in Firebase Secret Manager."
        );
      }
      if (status === 402 || /credit|balance|billing/i.test(errMsg)) {
        throw new AiCoachError(
          "resource-exhausted",
          "Prepaid Anthropic credit balance is depleted. Top up credits in the Anthropic Console to resume AI drafts."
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

    let narrative;
    try {
      narrative = extractNarrativeFromAnthropicResponse(responseJson);
    } catch (err) {
      await refundQuota();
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
      usage: responseJson?.usage
        ? {
            inputTokens: nonNegInt(responseJson.usage.input_tokens, 1000000),
            outputTokens: nonNegInt(responseJson.usage.output_tokens, 1000000),
          }
        : undefined,
    };
  };
}

module.exports = {
  AI_USAGE_COLLECTION,
  ANTHROPIC_API_URL,
  ANTHROPIC_VERSION,
  DEFAULT_DAILY_LIMIT_PER_COACH,
  DEFAULT_MODEL,
  PROMPT_VERSION,
  REPORT_NOTES_SUBCOLLECTION,
  AiCoachError,
  buildAnthropicRequestBody,
  computeMetricsHash,
  createGenerateAthleteReportNarrative,
  extractNarrativeFromAnthropicResponse,
  sanitizeMetrics,
};
