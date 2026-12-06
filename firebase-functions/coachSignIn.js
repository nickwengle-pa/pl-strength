"use strict";

/**
 * Server-side coach / admin sign-in.
 *
 * The coach experience is deliberately simple: first name, last name, and one
 * shared code. This module keeps that experience but moves the code check off
 * the browser. The browser sends what the coach typed; the server compares it
 * with codes held in Secret Manager, records the role on the ACCOUNT itself
 * (Firebase Auth custom claims, which no browser can write under any Firestore
 * rules, old or new), and returns a custom sign-in token.
 *
 * Firestore rules trust only those claims, and only on a session that was
 * opened with a token from this function. The roles/{uid} document is still
 * written, but only so the app can list coaches and remember team choices; it
 * is not what grants access.
 *
 * The logic lives here, with its dependencies passed in, so it can be tested
 * without deploying anything. index.js wires it to a callable function.
 */

const crypto = require("node:crypto");
const net = require("node:net");

const COACH_EMAIL_DOMAIN = "pl.strength";
const ATTEMPTS_COLLECTION = "coachSignInAttempts";
const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_NAME_LENGTH = 60;
const MAX_CODE_LENGTH = 64;
const MIN_CODE_LENGTH = 6;

// Codes that are refused even if someone sets them: the two that shipped in
// the old public bundle, and the handful everybody tries first.
const GUESSABLE_CODES = new Set([
  "2468",
  "1357",
  "123456",
  "1234567",
  "12345678",
  "123456789",
  "1234567890",
  "654321",
  "PASSWORD",
  "QWERTY",
  "ABC123",
  "ABCDEF",
  "COACH1",
  "COACH123",
]);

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

/**
 * A configured code is usable only if it is long enough and not one of the
 * obvious ones. Wrong-code limiting slows guessing down; it cannot make a
 * short or famous code safe.
 */
const isUsableCode = (code) =>
  typeof code === "string" &&
  code.length >= MIN_CODE_LENGTH &&
  !/^(.)\1*$/.test(code) &&
  !GUESSABLE_CODES.has(code);

const digest = (value) => crypto.createHash("sha256").update(value).digest();

/** Constant-time comparison so response timing does not leak the code. */
const codesMatch = (entered, expected) => {
  if (!entered || !expected) return false;
  return crypto.timingSafeEqual(digest(entered), digest(expected));
};

/**
 * The caller's network address, for wrong-code limiting.
 *
 * Do NOT use request.ip here. The functions runtime trusts every
 * X-Forwarded-For entry, so request.ip is the LEFT-most one, which is whatever
 * the caller typed into the header. Google's front end appends the address it
 * really accepted the connection from as the LAST entry; that is the only one
 * a caller cannot choose.
 *
 * @param {{headers?: Record<string, unknown>, socket?: {remoteAddress?: string}}} [req]
 */
const clientAddressFromRequest = (req) => {
  const header = req?.headers?.["x-forwarded-for"];
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (typeof raw === "string") {
    const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  const socketAddress = req?.socket?.remoteAddress;
  return typeof socketAddress === "string" ? socketAddress : "";
};

/**
 * Collapse an address to the unit one person or one building controls. A
 * single home or phone connection owns a whole IPv6 /64 (billions of billions
 * of addresses), so counting per full IPv6 address would count nothing.
 */
const rateLimitBucket = (address) => {
  const value = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (!value) return "unknown";
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  const bare = value.replace(/^\[|\]$/g, "").split("%")[0];
  if (net.isIPv4(bare)) return bare;
  if (!net.isIPv6(bare)) return `other:${bare.slice(0, 64)}`;
  const [head, tail = ""] = bare.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups = bare.includes("::")
    ? [
        ...headGroups,
        ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0"),
        ...tailGroups,
      ]
    : headGroups;
  const prefix = groups
    .slice(0, 4)
    .map((group) => (parseInt(group, 16) || 0).toString(16))
    .join(":");
  return `${prefix}::/64`;
};

const attemptDocId = (address) =>
  crypto
    .createHash("sha256")
    .update(`coach-sign-in:${rateLimitBucket(address)}`)
    .digest("hex");

const randomPassword = () => crypto.randomBytes(32).toString("base64url");

/**
 * @param {object} deps
 * @param {import("firebase-admin/auth").Auth} deps.auth
 * @param {import("firebase-admin/firestore").Firestore} deps.db
 * @param {typeof import("firebase-admin/firestore").FieldValue} deps.FieldValue
 * @param {() => {coach: string, admin: string}} deps.getCodes
 * @param {() => number} [deps.now]
 * @param {(message: string, details?: object) => void} [deps.warn]
 */
function createCoachSignIn({ auth, db, FieldValue, getCodes, now = Date.now, warn = () => {} }) {
  const attemptRef = (ip) => db.collection(ATTEMPTS_COLLECTION).doc(attemptDocId(ip));

  /**
   * Count this attempt BEFORE the code is looked at, in one transaction with
   * the limit check. Checking first and counting afterwards would let a burst
   * of parallel guesses all slip under the limit together.
   *
   * @returns {Promise<boolean>} false when this address is over the limit.
   */
  const reserveAttempt = (ip) => {
    const ref = attemptRef(ip);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() || {} : {};
      const windowStart = typeof data.windowStart === "number" ? data.windowStart : 0;
      const expired = now() - windowStart > ATTEMPT_WINDOW_MS;
      const count = expired ? 0 : typeof data.count === "number" ? data.count : 0;
      if (count >= MAX_FAILED_ATTEMPTS) return false;
      tx.set(ref, { count: count + 1, windowStart: expired ? now() : windowStart });
      return true;
    });
  };

  /** A correct code is not a failed attempt: give the reserved slot back. */
  const releaseAttempt = async (ip) => {
    const ref = attemptRef(ip);
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const data = snap.data() || {};
        const count = typeof data.count === "number" ? data.count : 0;
        if (count <= 0) return;
        tx.set(ref, { ...data, count: count - 1 });
      });
    } catch (err) {
      // Worst case a correct sign-in stays counted for 15 minutes.
      warn("coachSignIn could not release a rate-limit slot", {
        errorDetail: err?.message ?? String(err),
      });
    }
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
    const ip = context.ip || "";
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
    const configuredAdminCode = normalizeCode(codes?.admin);
    if (!isUsableCode(coachCode)) {
      warn(
        "coachSignIn refused: COACH_PASSCODE is missing, shorter than " +
          `${MIN_CODE_LENGTH} characters, or too easy to guess. Set a new one.`
      );
      throw new CoachSignInError(
        "failed-precondition",
        "Coach Sign-In Is Not Set Up Yet. Ask Your Admin."
      );
    }
    // An admin code that is weak, or the same as the coach code, grants
    // nothing: otherwise every coach would quietly become an admin.
    const adminEnabled =
      isUsableCode(configuredAdminCode) && !codesMatch(configuredAdminCode, coachCode);
    if (!adminEnabled && configuredAdminCode) {
      warn(
        "coachSignIn: ADMIN_COACH_PASSCODE is ignored because it is too short, too easy " +
          "to guess, or the same as COACH_PASSCODE. Nobody can sign in as admin until it is changed."
      );
    }
    // Compare against something either way so timing looks the same.
    const adminCode = adminEnabled ? configuredAdminCode : randomPassword();

    if (!(await reserveAttempt(ip))) {
      throw new CoachSignInError(
        "resource-exhausted",
        "Too Many Wrong Codes. Wait 15 Minutes And Try Again."
      );
    }

    // Evaluate both so timing does not reveal which code was close.
    const isCoachCode = codesMatch(entered, coachCode);
    const isAdminCode = codesMatch(entered, adminCode) && adminEnabled;
    if (!isCoachCode && !isAdminCode) {
      // The reserved attempt stays counted.
      throw new CoachSignInError(
        "permission-denied",
        "That Passcode Does Not Match. Check With Your Admin For The Current Coach Code."
      );
    }
    await releaseAttempt(ip);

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
    const existingClaims =
      user.customClaims && typeof user.customClaims === "object" ? user.customClaims : {};

    // Prove we can sign a token BEFORE changing anything about the account.
    // If the project is not set up for it (the function's service account
    // needs "Service Account Token Creator" on itself) this throws here, and
    // an existing coach's password and role are left exactly as they were.
    // The token actually returned is minted at the end, after the password
    // change below, so it can never be older than the account's credentials.
    await auth.createCustomToken(uid);

    // Coach accounts made before this function existed share a password that
    // was derived from the old, public code. So did any account someone made
    // for themselves under a coach's name. Replace it with a random one nobody
    // knows, which also ends every session opened with the old password.
    //
    // "Has this account been through here before?" is answered by the claim
    // this function sets, never by the roles document: under the old rules a
    // browser could write anything it liked into that document.
    if (!created && existingClaims.coach !== true) {
      await auth.updateUser(uid, { password: randomPassword() });
    }

    // This is what grants access. Custom claims live on the Auth account, are
    // writable only with the Admin SDK, and travel inside the session token
    // that Firestore rules read.
    await auth.setCustomUserClaims(uid, { ...existingClaims, coach: true, admin: isAdmin });

    const roleRef = db.collection("roles").doc(uid);
    const roleSnap = await roleRef.get();
    const existing = roleSnap.exists ? roleSnap.data() || {} : {};

    const historyKey = isAdmin ? "admin" : "coach";
    const payload = {
      roles,
      updatedAt: FieldValue.serverTimestamp(),
      // Shapes from older versions. Clear them so the list of coaches the app
      // shows matches what the server granted.
      role: FieldValue.delete(),
      admin: FieldValue.delete(),
      coach: FieldValue.delete(),
      serverAuth: FieldValue.delete(),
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
  MIN_CODE_LENGTH,
  CoachSignInError,
  buildCoachEmail,
  clientAddressFromRequest,
  createCoachSignIn,
  isUsableCode,
  normalizeCode,
  rateLimitBucket,
};
