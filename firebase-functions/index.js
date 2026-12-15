"use strict";

const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const functions = require("firebase-functions");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const {
  CoachSignInError,
  clientAddressFromRequest,
  createCoachSignIn,
  createManageStaffCodes,
} = require("./coachSignIn");
const {
  AiCoachError,
  DEFAULT_MODEL,
  createAdviseAthleteProgression,
  createAskRosterAssistant,
  createAthleteSessionHelper,
  createGenerateAthleteReportNarrative,
} = require("./aiCoach");

// Initialize the Admin SDK once per process.
initializeApp();
const AUTH_DELETE_QUEUE_COLLECTION = "authDeleteQueue";
const ATTENDANCE_COLLECTION = "attendance";
const ATTENDANCE_STATUS_COLLECTION = "attendanceStatus";
const ATTENDANCE_CHECKINS_COLLECTION = "attendanceCheckins";
const JUNIOR_HIGH_TEAM = "football-junior-high";

const asObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

const sanitizeName = (value) =>
  typeof value === "string" ? value.trim().slice(0, 60) : "";

const sanitizeSessionKey = (value) => {
  if (typeof value !== "string") return "";
  const raw = value.trim().slice(0, 60);
  return raw.replace(/[^a-zA-Z0-9_-]/g, "-");
};

const sanitizeSessionLabel = (value) =>
  typeof value === "string" ? value.trim().slice(0, 60) : "";

const sanitizeDate = (value) =>
  typeof value === "string" ? value.trim().slice(0, 40) : "";

const normalizeDateList = (value) =>
  Array.from(
    new Set(
      (Array.isArray(value) ? value : [])
        .map((entry) => (typeof entry === "string" ? entry.trim().slice(0, 40) : ""))
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b));

const normalizeSessionsForDate = (value, fallbackSession) => {
  const rows = [];
  const seenKeys = new Set();
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const keyCandidate = sanitizeSessionKey(entry.key);
      const labelCandidate = sanitizeSessionLabel(entry.label);
      let key = keyCandidate || `session-${index + 1}`;
      if (!key) key = `session-${index + 1}`;
      while (seenKeys.has(key)) {
        key = `${key}-${seenKeys.size + 1}`;
      }
      seenKeys.add(key);
      rows.push({
        key,
        label: labelCandidate || `Session ${index + 1}`,
      });
    });
  }
  if (rows.length > 0) return rows;
  if (fallbackSession) {
    return [
      {
        key: sanitizeSessionKey(fallbackSession.key) || "session-1",
        label: sanitizeSessionLabel(fallbackSession.label) || "After School",
      },
    ];
  }
  return [{ key: "session-1", label: "After School" }];
};

const normalizeSessionLocksForDate = (value, sessions) => {
  const source = asObject(value);
  const locks = {};
  sessions.forEach((session) => {
    locks[session.key] = source[session.key] === true;
  });
  return locks;
};

const normalizeNameToken = (value) => sanitizeName(value).toLowerCase();

const buildAttendanceAthleteIdForUid = (uid) =>
  `uid-${uid}`.replace(/[^a-zA-Z0-9_-]/g, "_");

const buildAttendanceDayKey = (team, date) => `${team}__${date}`;

const findMatchingAttendanceAthleteIndex = (athletes, checkin) => {
  if (checkin.athleteId) {
    const byId = athletes.findIndex((athlete) => athlete.id === checkin.athleteId);
    if (byId >= 0) return byId;
  }
  const byUid = athletes.findIndex(
    (athlete) =>
      athlete &&
      typeof athlete === "object" &&
      athlete.level === checkin.team &&
      athlete.uid === checkin.uid
  );
  if (byUid >= 0) return byUid;

  const first = normalizeNameToken(checkin.firstName);
  const last = normalizeNameToken(checkin.lastName);
  if (!first || !last) return -1;

  return athletes.findIndex(
    (athlete) =>
      athlete &&
      typeof athlete === "object" &&
      athlete.level === checkin.team &&
      normalizeNameToken(athlete.firstName) === first &&
      normalizeNameToken(athlete.lastName) === last
  );
};

/**
 * Background worker that reacts to documents written into the
 * authDeleteQueue collection. The roster UI writes the UID there whenever
 * a coach should be fully removed. We delete the corresponding Firebase Auth
 * account and clean up the queue entry.
 */
exports.handleDeleteAuthUserQueue = functions.firestore
  .document(`${AUTH_DELETE_QUEUE_COLLECTION}/{uid}`)
  .onWrite(async (change, context) => {
    const snap = change.after;
    if (!snap.exists) {
      return;
    }

    const payload = snap.data() ?? {};
    const targetUid =
      (typeof payload.uid === "string" && payload.uid.trim()) || context.params.uid;
    const queueDocId = context.params.uid;
    const status =
      typeof payload.status === "string" && payload.status.trim()
        ? payload.status.trim().toLowerCase()
        : "pending";

    if (!targetUid) {
      functions.logger.warn("Queue document missing UID", {
        context: context.params,
        queueDocId,
      });
      await snap.ref.delete();
      return;
    }

    if (status !== "pending") {
      functions.logger.debug("Skipping queue document with non-pending status", {
        queueDocId,
        targetUid,
        status,
      });
      return;
    }

    const previous = change.before.exists ? change.before.data() ?? {} : {};
    const attemptCount =
      typeof previous.attemptCount === "number" && Number.isFinite(previous.attemptCount)
        ? previous.attemptCount + 1
        : 1;

    await snap.ref.set(
      {
        status: "processing",
        attemptCount,
        lastAttemptAt: FieldValue.serverTimestamp(),
        lastError: FieldValue.delete(),
        lastErrorCode: FieldValue.delete(),
      },
      { merge: true }
    );

    functions.logger.info("Deleting auth user from queue", {
      queueDocId,
      targetUid,
      attemptCount,
    });

    try {
      await getAuth().deleteUser(targetUid);
    } catch (error) {
      const code =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : "unknown";
      const message = error instanceof Error ? error.message : String(error);

      if (code === "auth/user-not-found") {
        functions.logger.info("Auth user already deleted; removing queue doc", {
          queueDocId,
          targetUid,
          attemptCount,
        });
        await snap.ref.delete();
        return;
      }

      functions.logger.error("Failed to delete auth user", {
        queueDocId,
        targetUid,
        attemptCount,
        errorCode: code,
        errorMessage: message,
        errorStack: error instanceof Error ? error.stack : undefined,
      });

      await snap.ref.set(
        {
          status: "failed",
          lastErrorCode: code,
          lastError: message,
          lastAttemptAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return;
    }

    try {
      await snap.ref.delete();
    } catch (error) {
      functions.logger.error("Deleted auth user but failed to remove queue doc", {
        queueDocId,
        targetUid,
        error: error instanceof Error ? error.message : error,
      });
      throw error;
    }

    functions.logger.info("Removed auth user and queue doc", {
      queueDocId,
      targetUid,
      attemptCount,
    });
  });

/**
 * Auto-approve attendance check-ins for Football Junior High and write them
 * directly into the attendance sheet. This keeps athlete-side permissions narrow
 * while still allowing no-review flow for this team.
 */
exports.autoApproveJuniorHighAttendanceCheckin = functions.firestore
  .document(`${ATTENDANCE_CHECKINS_COLLECTION}/{docId}`)
  .onCreate(async (snap, context) => {
    const payload = snap.data() ?? {};
    const team = typeof payload.team === "string" ? payload.team.trim() : "";
    if (team !== JUNIOR_HIGH_TEAM) {
      return;
    }

    const date = sanitizeDate(payload.date);
    const uid = typeof payload.uid === "string" ? payload.uid.trim() : "";
    if (!date || !uid) {
      functions.logger.warn("Skipping junior-high checkin with missing identifiers", {
        docId: context.params.docId,
        team,
        date,
        uid,
      });
      return;
    }

    const db = getFirestore();
    const checkinRef = snap.ref;
    const statusRef = db.collection(ATTENDANCE_STATUS_COLLECTION).doc(team);
    const attendanceRef = db.collection(ATTENDANCE_COLLECTION).doc(team);

    await db.runTransaction(async (tx) => {
      const [checkinSnap, statusSnap, attendanceSnap] = await Promise.all([
        tx.get(checkinRef),
        tx.get(statusRef),
        tx.get(attendanceRef),
      ]);
      if (!checkinSnap.exists) return;

      const checkinData = checkinSnap.data() ?? {};
      const currentStatus =
        typeof checkinData.status === "string" ? checkinData.status.trim().toLowerCase() : "pending";
      if (currentStatus !== "pending") return;

      const statusData = statusSnap.exists ? statusSnap.data() ?? {} : {};
      const statusDates = normalizeDateList(statusData.dates);
      if (!statusDates.includes(date)) {
        tx.set(
          checkinRef,
          {
            status: "rejected",
            reviewedAt: FieldValue.serverTimestamp(),
            reviewedByName: "Auto (JH)",
          },
          { merge: true }
        );
        return;
      }

      const firstName = sanitizeName(checkinData.firstName);
      const lastName = sanitizeName(checkinData.lastName);
      const checkinSessionKey = sanitizeSessionKey(checkinData.sessionKey);
      const checkinSessionLabel = sanitizeSessionLabel(checkinData.sessionLabel);
      const fallbackSession = {
        key: checkinSessionKey || "session-1",
        label: checkinSessionLabel || "After School",
      };

      const statusSessionsByDate = asObject(statusData.sessionsByDate);
      const statusSessionLocksByDate = asObject(statusData.sessionLocks);
      const statusLockedDatesByDate = asObject(statusData.lockedDates);

      const sessionsForDate = normalizeSessionsForDate(
        statusSessionsByDate[date],
        fallbackSession
      );
      const sessionLocksForDate = normalizeSessionLocksForDate(
        statusSessionLocksByDate[date],
        sessionsForDate
      );
      const explicitDateLocked = statusLockedDatesByDate[date] === true;
      const allSessionsLocked =
        sessionsForDate.length > 0 &&
        sessionsForDate.every((session) => sessionLocksForDate[session.key] === true);
      const preferredSession = checkinSessionKey
        ? sessionsForDate.find(
            (session) =>
              session.key === checkinSessionKey && sessionLocksForDate[session.key] !== true
          ) ?? null
        : null;
      const firstUnlockedSession =
        sessionsForDate.find((session) => sessionLocksForDate[session.key] !== true) ?? null;
      const assignedSession = preferredSession ?? firstUnlockedSession;
      if (explicitDateLocked || allSessionsLocked || !assignedSession) {
        tx.set(
          checkinRef,
          {
            status: "rejected",
            reviewedAt: FieldValue.serverTimestamp(),
            reviewedByName: "Auto (JH)",
          },
          { merge: true }
        );
        return;
      }

      const attendanceData = attendanceSnap.exists ? attendanceSnap.data() ?? {} : {};
      const baseDates = normalizeDateList(attendanceData.dates);
      const nextDates = baseDates.includes(date)
        ? [...baseDates]
        : [...baseDates, date].sort((a, b) => a.localeCompare(b));

      const athletes = Array.isArray(attendanceData.athletes)
        ? attendanceData.athletes
            .filter((row) => row && typeof row === "object")
            .map((row) => ({ ...row }))
        : [];
      const records = { ...asObject(attendanceData.records) };
      const sessionSelections = { ...asObject(attendanceData.sessionSelections) };

      const attendanceSessionsByDate = asObject(attendanceData.sessionsByDate);
      const attendanceSessionLocksByDate = asObject(attendanceData.sessionLocks);
      const attendanceLockedDatesByDate = asObject(attendanceData.lockedDates);

      const nextSessionsByDate = {};
      const nextSessionLocksByDate = {};
      const nextLockedDates = {};
      nextDates.forEach((value) => {
        const sessions = normalizeSessionsForDate(
          attendanceSessionsByDate[value],
          normalizeSessionsForDate(statusSessionsByDate[value], fallbackSession)[0]
        );
        const locks = normalizeSessionLocksForDate(
          attendanceSessionLocksByDate[value] ?? statusSessionLocksByDate[value],
          sessions
        );
        const lockAll =
          attendanceLockedDatesByDate[value] === true || statusLockedDatesByDate[value] === true;
        const allLocked =
          sessions.length > 0 && sessions.every((session) => locks[session.key] === true);
        nextSessionsByDate[value] = sessions;
        nextSessionLocksByDate[value] = locks;
        nextLockedDates[value] = lockAll || allLocked;
      });

      // Always use attendance status as source of truth for the active check-in date.
      nextSessionsByDate[date] = sessionsForDate;
      nextSessionLocksByDate[date] = sessionLocksForDate;
      nextLockedDates[date] = explicitDateLocked || allSessionsLocked;

      const athleteIdFromCheckin =
        typeof checkinData.athleteId === "string" && checkinData.athleteId.trim()
          ? checkinData.athleteId.trim()
          : "";
      let athleteIndex = findMatchingAttendanceAthleteIndex(athletes, {
        team,
        uid,
        athleteId: athleteIdFromCheckin,
        firstName,
        lastName,
      });
      let athleteId = athleteIndex >= 0 ? athletes[athleteIndex].id : "";
      if (athleteIndex < 0) {
        const baseId = buildAttendanceAthleteIdForUid(uid);
        const existingIds = new Set(
          athletes
            .map((athlete) => (typeof athlete.id === "string" ? athlete.id : ""))
            .filter(Boolean)
        );
        athleteId = baseId;
        let suffix = 2;
        while (existingIds.has(athleteId)) {
          athleteId = `${baseId}-${suffix}`;
          suffix += 1;
        }
        athletes.push({
          id: athleteId,
          uid,
          firstName: firstName || "Athlete",
          lastName,
          level: team,
        });
        athleteIndex = athletes.length - 1;
      }

      const athleteRow = asObject(athletes[athleteIndex]);
      athletes[athleteIndex] = {
        ...athleteRow,
        id: athleteId,
        level:
          typeof athleteRow.level === "string" && athleteRow.level.trim() ? athleteRow.level : team,
        ...(typeof athleteRow.uid === "string" && athleteRow.uid.trim() ? {} : { uid }),
        ...(!athleteRow.firstName && firstName ? { firstName } : {}),
        ...(!athleteRow.lastName && lastName ? { lastName } : {}),
      };

      const row = { ...asObject(records[athleteId]) };
      nextDates.forEach((value) => {
        if (!(value in row)) row[value] = false;
      });
      row[date] = true;
      records[athleteId] = row;

      const selectionRow = { ...asObject(sessionSelections[athleteId]) };
      selectionRow[date] = assignedSession.key;
      sessionSelections[athleteId] = selectionRow;

      tx.set(
        attendanceRef,
        {
          dates: nextDates,
          athletes,
          records,
          sessionSelections,
          sessionsByDate: nextSessionsByDate,
          sessionLocks: nextSessionLocksByDate,
          lockedDates: nextLockedDates,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        checkinRef,
        {
          dayKey: buildAttendanceDayKey(team, date),
          athleteId,
          ...(firstName ? { firstName } : {}),
          ...(lastName ? { lastName } : {}),
          sessionKey: assignedSession.key,
          sessionLabel: assignedSession.label,
          status: "approved",
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedByName: "Auto (JH)",
        },
        { merge: true }
      );
    });

    functions.logger.info("Auto-approved junior-high attendance check-in", {
      docId: context.params.docId,
      team,
      date,
      uid,
    });
  });

// Backups: use Firestore's managed scheduled backups (whole database,
// workout logs included), not a function here. Set up once with:
//   firebase firestore:backups:schedules:create --database "(default)" \
//     --recurrence WEEKLY --day-of-week SUNDAY --retention 14w --project pl-strength

// Coach / admin sign-in.
//
// The sign-in screen sends the coach's name and the shared code they typed.
// The codes live in Secret Manager (never in the web bundle); this function
// checks the code, writes roles/{uid} with the Admin SDK and returns a custom
// token. Firestore rules no longer let a browser write its own role, so this
// is the only way to become a coach or admin.
//
// Set the codes once per project (and again whenever you want to change them):
//   firebase functions:secrets:set COACH_PASSCODE --project pl-strength
//   firebase functions:secrets:set ADMIN_COACH_PASSCODE --project pl-strength
const COACH_PASSCODE = defineSecret("COACH_PASSCODE");
const ADMIN_COACH_PASSCODE = defineSecret("ADMIN_COACH_PASSCODE");
// Key that seals the viewable copy of the coach code (Team Admin > View Coach
// Code). Any long random text, at least 16 characters; set it once:
//   firebase functions:secrets:set STAFF_CODE_KEY --project pl-strength
// Changing it later only means the current coach code must be set again
// before it can be viewed. Sign-in never uses it.
const STAFF_CODE_KEY = defineSecret("STAFF_CODE_KEY");

const runCoachSignIn = createCoachSignIn({
  auth: getAuth(),
  db: getFirestore(),
  FieldValue,
  getCodes: () => ({
    coach: COACH_PASSCODE.value(),
    admin: ADMIN_COACH_PASSCODE.value(),
  }),
  warn: (message, details) => functions.logger.warn(message, details || {}),
});

const runManageStaffCodes = createManageStaffCodes({
  auth: getAuth(),
  db: getFirestore(),
  FieldValue,
  getCodes: () => ({
    coach: COACH_PASSCODE.value(),
    admin: ADMIN_COACH_PASSCODE.value(),
  }),
  getViewKey: () => STAFF_CODE_KEY.value(),
  warn: (message, details) => functions.logger.warn(message, details || {}),
});

exports.coachSignIn = onCall(
  {
    secrets: [COACH_PASSCODE, ADMIN_COACH_PASSCODE],
    // A school has a handful of coaches; keep a runaway caller cheap.
    maxInstances: 5,
  },
  async (request) => {
    try {
      // Not request.rawRequest.ip: that one is whatever the caller put in the
      // X-Forwarded-For header. See clientAddressFromRequest.
      return await runCoachSignIn(request.data, {
        ip: clientAddressFromRequest(request.rawRequest),
      });
    } catch (err) {
      if (err instanceof CoachSignInError) {
        if (err.code === "permission-denied" || err.code === "resource-exhausted") {
          // No code, name or address: just enough to see guessing in the logs.
          functions.logger.warn("coachSignIn rejected", { reason: err.code });
        }
        throw new HttpsError(err.code, err.message);
      }
      // Not "message": the logger uses that key for its own text and would
      // overwrite the real error.
      functions.logger.error("coachSignIn failed", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
      throw new HttpsError("internal", "We Could Not Sign You In. Try Again In A Moment.");
    }
  }
);

exports.manageStaffCodes = onCall(
  {
    secrets: [COACH_PASSCODE, ADMIN_COACH_PASSCODE, STAFF_CODE_KEY],
    maxInstances: 5,
  },
  async (request) => {
    try {
      return await runManageStaffCodes(request.data, {
        auth: request.auth,
      });
    } catch (err) {
      if (err instanceof CoachSignInError) {
        throw new HttpsError(err.code, err.message);
      }
      functions.logger.error("manageStaffCodes failed", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
      throw new HttpsError("internal", "Could Not Update Sign-In Codes. Try Again In A Moment.");
    }
  }
);

// AI Athlete Report Card Narrative (Anthropic Claude Haiku 5.5).
//
// Set once per project with a $5 prepaid Anthropic API key (auto-reload OFF):
//   firebase functions:secrets:set ANTHROPIC_API_KEY --project pl-strength
//   firebase deploy --only functions:generateAthleteReportNarrative --project pl-strength
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

const runGenerateAthleteReportNarrative = createGenerateAthleteReportNarrative({
  auth: getAuth(),
  db: getFirestore(),
  FieldValue,
  getApiKey: () => ANTHROPIC_API_KEY.value(),
  model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
  warn: (message, details) => functions.logger.warn(message, details || {}),
});

exports.generateAthleteReportNarrative = onCall(
  {
    secrets: [ANTHROPIC_API_KEY],
    maxInstances: 5,
    timeoutSeconds: 30,
  },
  async (request) => {
    try {
      return await runGenerateAthleteReportNarrative(request.data, {
        auth: request.auth,
      });
    } catch (err) {
      if (err instanceof AiCoachError) {
        throw new HttpsError(err.code, err.message);
      }
      functions.logger.error("generateAthleteReportNarrative failed", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
      throw new HttpsError("internal", "Could Not Draft AI Summary. Try Again In A Moment.");
    }
  }
);

const runAdviseAthleteProgression = createAdviseAthleteProgression({
  auth: getAuth(),
  db: getFirestore(),
  FieldValue,
  getApiKey: () => ANTHROPIC_API_KEY.value(),
  model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
  warn: (message, details) => functions.logger.warn(message, details || {}),
});

exports.adviseAthleteProgression = onCall(
  {
    secrets: [ANTHROPIC_API_KEY],
    maxInstances: 5,
    timeoutSeconds: 30,
  },
  async (request) => {
    try {
      return await runAdviseAthleteProgression(request.data, {
        auth: request.auth,
      });
    } catch (err) {
      if (err instanceof AiCoachError) {
        throw new HttpsError(err.code, err.message);
      }
      functions.logger.error("adviseAthleteProgression failed", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
      throw new HttpsError("internal", "Could Not Analyze Progression. Try Again In A Moment.");
    }
  }
);

const runAskRosterAssistant = createAskRosterAssistant({
  auth: getAuth(),
  db: getFirestore(),
  FieldValue,
  getApiKey: () => ANTHROPIC_API_KEY.value(),
  model: process.env.ANTHROPIC_COACH_MODEL || process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
  warn: (message, details) => functions.logger.warn(message, details || {}),
});

exports.askRosterAssistant = onCall(
  {
    secrets: [ANTHROPIC_API_KEY],
    maxInstances: 5,
    timeoutSeconds: 45,
  },
  async (request) => {
    try {
      return await runAskRosterAssistant(request.data, {
        auth: request.auth,
      });
    } catch (err) {
      if (err instanceof AiCoachError) {
        throw new HttpsError(err.code, err.message);
      }
      functions.logger.error("askRosterAssistant failed", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
      throw new HttpsError("internal", "Could Not Answer Roster Question. Try Again In A Moment.");
    }
  }
);

const runAthleteSessionHelper = createAthleteSessionHelper({
  auth: getAuth(),
  db: getFirestore(),
  FieldValue,
  getApiKey: () => ANTHROPIC_API_KEY.value(),
  model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
  warn: (message, details) => functions.logger.warn(message, details || {}),
});

exports.athleteSessionHelper = onCall(
  {
    secrets: [ANTHROPIC_API_KEY],
    maxInstances: 10,
    timeoutSeconds: 25,
  },
  async (request) => {
    try {
      return await runAthleteSessionHelper(request.data, {
        auth: request.auth,
      });
    } catch (err) {
      if (err instanceof AiCoachError) {
        throw new HttpsError(err.code, err.message);
      }
      functions.logger.error("athleteSessionHelper failed", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
      throw new HttpsError("internal", "AI Helper Is Temporarily Unavailable. Try Again Shortly.");
    }
  }
);
