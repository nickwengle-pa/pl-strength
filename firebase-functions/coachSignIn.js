"use strict";

/**
 * Server-side coach / admin sign-in.
 *
 * The coach experience is deliberately simple: first name, last name, and one
 * shared code. This module keeps that experience but moves the code check off
 * the browser. The browser sends what the coach typed; the server compares it
 * with codes held in Secret Manager, writes the role document with the Admin
 * SDK, and returns a custom sign-in token.
 *
 * The logic lives here, with its dependencies passed in, so it can be tested
 * without deploying anything. index.js wires it to a callable function.
 */

const crypto = require("node:crypto");

const COACH_EMAIL_DOMAIN = "pl.strength";
const ATTEMPTS_COLLECTION = "coachSignInAttempts";
const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_NAME_LENGTH = 60;
const MAX_CODE_LENGTH = 64;

class CoachSignInError extends Error {
  /**
   * @param {string} code A functions HttpsError code, e.g. "permission-denied".
   * @param {string} message Safe to show to the person signing in.
   */
  constructor(code, message) {
    super(message);
    this.name = "CoachSignInError";
    this.code = code;
  }
}

const sanitizeName = (value) =>
  typeof value === "string"
    ? value.trim().replace(/\s+/g, " ").slice(0, MAX_NAME_LENGTH)
    : "";

// Must stay identical to buildCoachEmail in the web app so existing coach
// accounts (and everything stored under their uid) are found again.
const buildCoachEmail = (firstName, lastName) => {
  const canonical = `${firstName}${lastName}`.toLowerCase().replace(/[^a-z]/g, "");
  if (!canonical) return "";
  return `coach-${canonical}@${COACH_EMAIL_DOMAIN}`;
};

// Same normalisation the sign-in screen applies: codes are not case sensitive.
const normalizeCode = (value) =>
  typeof value === "string" ? value.trim().toUpperCase().slice(0, MAX_CODE_LENGTH) : "";

const digest = (value) => crypto.createHash("sha256").update(value).digest();

/** Constant-time comparison so response timing does not leak the code. */
const codesMatch = (entered, expected) => {
  if (!entered || !expected) return false;
  return crypto.timingSafeEqual(digest(entered), digest(expected));
};

const attemptDocId = (ip) =>
  crypto.createHash("sha256").update(`coach-sign-in:${ip || "unknown"}`).digest("hex");

const randomPassword = () => crypto.randomBytes(32).toString("base64url");

/**
 * @param {object} deps
 * @param {import("firebase-admin/auth").Auth} deps.auth
 * @param {import("firebase-admin/firestore").Firestore} deps.db
 * @param {typeof import("firebase-admin/firestore").FieldValue} deps.FieldValue
 * @param {() => {coach: string, admin: string}} deps.getCodes
 * @param {() => number} [deps.now]
 */
function createCoachSignIn({ auth, db, FieldValue, getCodes, now = Date.now }) {
  const attemptRef = (ip) => db.collection(ATTEMPTS_COLLECTION).doc(attemptDocId(ip));

  const readFailures = async (ip) => {
    const snap = await attemptRef(ip).get();
    if (!snap.exists) return 0;
    const data = snap.data() || {};
    const windowStart = typeof data.windowStart === "number" ? data.windowStart : 0;
    if (now() - windowStart > ATTEMPT_WINDOW_MS) return 0;
    return typeof data.count === "number" ? data.count : 0;
  };

  const recordFailure = async (ip) => {
    const ref = attemptRef(ip);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() || {} : {};
      const windowStart = typeof data.windowStart === "number" ? data.windowStart : 0;
      const expired = now() - windowStart > ATTEMPT_WINDOW_MS;
      tx.set(ref, {
        count: expired ? 1 : (typeof data.count === "number" ? data.count : 0) + 1,
        windowStart: expired ? now() : windowStart,
      });
    });
  };

  const findOrCreateCoachUser = async (email, displayName) => {
    try {
      return { user: await auth.getUserByEmail(email), created: false };
    } catch (err) {
      if (err?.code !== "auth/user-not-found") throw err;
    }
    try {
      const user = await auth.createUser({
        email,
        displayName,
        password: randomPassword(),
      });
      return { user, created: true };
    } catch (err) {
      // Two sign-ins for a brand new coach raced; the other one created it.
      if (err?.code === "auth/email-already-exists") {
        return { user: await auth.getUserByEmail(email), created: false };
      }
      throw err;
    }
  };

  /**
   * @param {{firstName?: unknown, lastName?: unknown, code?: unknown}} data
   * @param {{ip?: string}} [context]
   */
  return async function coachSignIn(data, context = {}) {
    const ip = context.ip || "unknown";
    const firstName = sanitizeName(data?.firstName);
    const lastName = sanitizeName(data?.lastName);
    const entered = normalizeCode(data?.code);
    const email = buildCoachEmail(firstName, lastName);

    if (!firstName || !lastName || !email) {
      throw new CoachSignInError("invalid-argument", "Enter First And Last Name.");
    }
    if (!entered) {
      throw new CoachSignInError("invalid-argument", "Enter The Coach Passcode.");
    }

    const codes = getCodes();
    const coachCode = normalizeCode(codes?.coach);
    const adminCode = normalizeCode(codes?.admin);
    if (!coachCode) {
      throw new CoachSignInError(
        "failed-precondition",
        "Coach Sign-In Is Not Set Up Yet. Ask Your Admin."
      );
    }

    if ((await readFailures(ip)) >= MAX_FAILED_ATTEMPTS) {
      throw new CoachSignInError(
        "resource-exhausted",
        "Too Many Wrong Codes. Wait 15 Minutes And Try Again."
      );
    }

    // Evaluate both so timing does not reveal which code was close.
    const isCoachCode = codesMatch(entered, coachCode);
    const isAdminCode = codesMatch(entered, adminCode);
    if (!isCoachCode && !isAdminCode) {
      await recordFailure(ip);
      throw new CoachSignInError(
        "permission-denied",
        "That Passcode Does Not Match. Check With Your Admin For The Current Coach Code."
      );
    }

    // Matches the long-standing behaviour: the code you sign in with decides
    // the role for this account. The admin code grants admin + coach; the
    // coach code grants coach only (and drops admin if it was there).
    const isAdmin = isAdminCode;
    const roles = isAdmin ? ["admin", "coach"] : ["coach"];

    const { user, created } = await findOrCreateCoachUser(
      email,
      `${firstName} ${lastName}`
    );
    const uid = user.uid;

    // Prove we can sign a token BEFORE changing anything about the account.
    // If the project is not set up for it (the function's service account
    // needs "Service Account Token Creator" on itself) this throws here, and
    // an existing coach's password and role are left exactly as they were.
    // The token actually returned is minted at the end, after the password
    // change below, so it can never be older than the account's credentials.
    await auth.createCustomToken(uid);

    const roleRef = db.collection("roles").doc(uid);
    const roleSnap = await roleRef.get();
    const existing = roleSnap.exists ? roleSnap.data() || {} : {};

    // Coach accounts made before this function existed share a password that
    // was derived from the old, public code. So did any account someone made
    // for themselves under a coach's name. Replace it once with a random one
    // nobody knows; from here on the only way in is through this function.
    if (!created && existing.serverAuth !== true) {
      await auth.updateUser(uid, { password: randomPassword() });
    }

    const historyKey = isAdmin ? "admin" : "coach";
    const payload = {
      roles,
      serverAuth: true,
      updatedAt: FieldValue.serverTimestamp(),
      // Legacy shapes the web app still understands as roles. Clear them so a
      // coach-code sign-in really does drop admin.
      role: FieldValue.delete(),
      admin: FieldValue.delete(),
      coach: FieldValue.delete(),
      accessHistory: {
        [historyKey]: {
          roles,
          teamScopes: Array.isArray(existing.teamScopes) ? existing.teamScopes : [],
          teamAnchor: typeof existing.teamAnchor === "string" ? existing.teamAnchor : null,
          lastUsed: FieldValue.serverTimestamp(),
        },
      },
    };
    await roleRef.set(payload, { merge: true });

    const token = await auth.createCustomToken(uid);
    return { token, uid, roles, isAdmin, createdAccount: created };
  };
}

module.exports = {
  ATTEMPTS_COLLECTION,
  ATTEMPT_WINDOW_MS,
  MAX_FAILED_ATTEMPTS,
  CoachSignInError,
  buildCoachEmail,
  createCoachSignIn,
  normalizeCode,
};
