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
 * Firestore rules trust those claims only on a session that this exact
 * function opened: the sign-in token it returns carries its own session
 * claims (STAFF_SESSION_CLAIM, ADMIN_SESSION_CLAIM), which tokens from any
 * other source (an older build, the retired claimCoachRole experiment, a
 * password) never have. So a role belongs to the sign-in that typed the code,
 * not merely to the account. The roles/{uid} document is still written, but
 * only so the app can list coaches and remember team choices; it grants
 * nothing.
 *
 * The logic lives here, with its dependencies passed in, so it can be tested
 * without deploying anything. index.js wires it to a callable function.
 */

const crypto = require("node:crypto");
const net = require("node:net");

const COACH_EMAIL_DOMAIN = "pl.strength";
const ATTEMPTS_COLLECTION = "coachSignInAttempts";
const SERVER_CONFIG_COLLECTION = "serverConfig";
const PASSCODES_DOC_ID = "passcodes";
const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_NAME_LENGTH = 60;
// The sign-in screens accept up to 32 characters; a longer code could never be
// typed in full, so it is refused like a weak one.
const MAX_CODE_LENGTH = 64;
const MAX_TYPABLE_CODE_LENGTH = 32;
const MIN_CODE_LENGTH = 6;
const MAX_TEAM_SCOPES = 20;
const MAX_TEAM_ID_LENGTH = 64;

// Put on every sign-in token this function returns, and required by the
// Firestore rules. Bump the number to make every earlier session stop counting
// as staff (everyone then types the code once more).
const STAFF_SESSION_CLAIM = "staffSession";
const STAFF_SESSION_VERSION = 2;
// True only on a session opened with the admin code.
const ADMIN_SESSION_CLAIM = "adminSession";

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
 * A configured code is usable only if it is long enough, mixes letters and
 * digits, and is not one of the obvious ones. Wrong-code limiting slows
 * guessing down; it cannot make a short, all-digit or famous code safe.
 */
const isUsableCode = (code) =>
  typeof code === "string" &&
  code.length >= MIN_CODE_LENGTH &&
  code.length <= MAX_TYPABLE_CODE_LENGTH &&
  /[A-Z]/.test(code) &&
  /[0-9]/.test(code) &&
  !/^(.)\1*$/.test(code) &&
  !GUESSABLE_CODES.has(code);

/** Team ids copied from the role document, kept short and few. */
const sanitizeTeamScopes = (value) =>
  Array.isArray(value)
    ? value
        .filter((team) => typeof team === "string" && team && team.length <= MAX_TEAM_ID_LENGTH)
        .slice(0, MAX_TEAM_SCOPES)
    : [];

const digest = (value) => crypto.createHash("sha256").update(value).digest();

/** Constant-time comparison so response timing does not leak the code. */
const codesMatch = (entered, expected) => {
  if (!entered || !expected) return false;
  return crypto.timingSafeEqual(digest(entered), digest(expected));
};

const SCRYPT_KEYLEN = 32;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

/** Salted scrypt hash for storing admin-updated passcodes in server-only Firestore. */
const hashCode = (normalizedCode) => {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .scryptSync(normalizedCode, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS)
    .toString("hex");
  return { salt, hash };
};

const isValidStoredHash = (entry) =>
  Boolean(
    entry &&
      typeof entry === "object" &&
      typeof entry.salt === "string" &&
      entry.salt.length >= 16 &&
      typeof entry.hash === "string" &&
      /^[0-9a-f]{64}$/i.test(entry.hash)
  );

/** Constant-time verification against a stored salted scrypt hash. */
const verifyHashedCode = (entered, entry) => {
  if (!entered || !isValidStoredHash(entry)) return false;
  const derived = crypto.scryptSync(entered, entry.salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS);
  const expected = Buffer.from(entry.hash, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
};

/**
 * Viewable copy of the coach code, so an admin can look it up instead of
 * resetting it for everyone. The admin code is never kept this way.
 *
 * The copy is sealed with AES-256-GCM under a key from Secret Manager
 * (STAFF_CODE_KEY), so the Firestore document, its backups and anyone with
 * only database access still see no usable code. The coach hash's salt is the
 * additional authenticated data, so a copy only opens next to the hash it was
 * written with; a copy left over from an older code fails to open instead of
 * showing the wrong code.
 */
// The key must be machine-random (e.g. 32 random bytes, base64), not a phrase:
// someone holding a Firestore export could otherwise guess it offline.
const VIEW_KEY_MIN_LENGTH = 32;
const VIEW_KEY_INFO = "pl-strength staff code view v1";
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const CODE_VIEWS_COLLECTION = "staffCodeViews";

const deriveViewKey = (rawKey) => {
  if (typeof rawKey !== "string" || rawKey.trim().length < VIEW_KEY_MIN_LENGTH) return null;
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(rawKey.trim(), "utf8"), Buffer.alloc(0), VIEW_KEY_INFO, 32)
  );
};

const viewAad = (hashEntry) => Buffer.from(`coach:${hashEntry.salt}`, "utf8");

const sealCoachCode = (normalizedCode, hashEntry, key) => {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(viewAad(hashEntry));
  const data = Buffer.concat([cipher.update(normalizedCode, "utf8"), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
};

const isValidSealed = (entry) =>
  Boolean(
    entry &&
      typeof entry === "object" &&
      entry.v === 1 &&
      typeof entry.iv === "string" &&
      typeof entry.tag === "string" &&
      typeof entry.data === "string"
  );

/** The sealed code, or null if it is missing, tampered with, or from another code. */
const openCoachCode = (sealed, hashEntry, key) => {
  if (!key || !isValidSealed(sealed) || !isValidStoredHash(hashEntry)) return null;
  try {
    const iv = Buffer.from(sealed.iv, "base64");
    const tag = Buffer.from(sealed.tag, "base64");
    if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAAD(viewAad(hashEntry));
    decipher.setAuthTag(tag);
    const code = Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    // Belt and braces: only ever show a code the live hash accepts.
    return verifyHashedCode(code, hashEntry) ? code : null;
  } catch {
    return null;
  }
};

const toMillis = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (value && typeof value.seconds === "number") return value.seconds * 1000;
  return null;
};

const buildPasscodeMatchers = (override, secretCodesRaw, warn) => {
  const secretCodes = secretCodesRaw || {};
  const secretCoach = normalizeCode(secretCodes.coach);
  const secretAdmin = normalizeCode(secretCodes.admin);

  const coachOverride = isValidStoredHash(override?.coach) ? override.coach : null;
  const adminOverride = isValidStoredHash(override?.admin) ? override.admin : null;

  const coachReady = Boolean(coachOverride) || isUsableCode(secretCoach);
  const coachMatches = (entered) =>
    coachOverride ? verifyHashedCode(entered, coachOverride) : codesMatch(entered, secretCoach);

  let adminEnabled = false;
  let adminMatches = () => false;
  if (adminOverride) {
    adminEnabled = true;
    adminMatches = (entered) => verifyHashedCode(entered, adminOverride);
  } else if (isUsableCode(secretAdmin)) {
    // Reject a secret admin code that duplicates the active coach code.
    const duplicatesCoach = coachReady && coachMatches(secretAdmin);
    if (duplicatesCoach) {
      warn(
        "coachSignIn: ADMIN_COACH_PASSCODE is ignored because it is too short, too easy " +
          "to guess, or the same as COACH_PASSCODE. Nobody can sign in as admin until it is changed."
      );
    } else {
      adminEnabled = true;
      adminMatches = (entered) => codesMatch(entered, secretAdmin);
    }
  } else if (secretAdmin) {
    warn(
      "coachSignIn: ADMIN_COACH_PASSCODE is ignored because it is too short, too easy " +
        "to guess, or the same as COACH_PASSCODE. Nobody can sign in as admin until it is changed."
    );
  }

  const dummy = randomPassword();
  return {
    override,
    coachReady,
    coachMatches,
    adminEnabled,
    adminMatches: adminEnabled ? adminMatches : (entered) => codesMatch(entered, dummy),
    coachSource: coachOverride ? "custom" : "secret",
    adminSource: adminOverride ? "custom" : "secret",
  };
};

/**
 * Resolve active coach & admin matchers: server-only Firestore overrides
 * (`serverConfig/passcodes`) take precedence per role over Secret Manager.
 */
const loadPasscodeConfig = async (db, getCodes, warn) => {
  let override = null;
  try {
    const snap = await db.collection(SERVER_CONFIG_COLLECTION).doc(PASSCODES_DOC_ID).get();
    if (snap.exists) {
      override = snap.data() || null;
    }
  } catch (err) {
    warn("coachSignIn could not read serverConfig/passcodes; falling back to secrets", {
      errorDetail: err?.message ?? String(err),
    });
  }
  return buildPasscodeMatchers(override, getCodes(), warn);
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
  // "[v6]:port" and "1.2.3.4:port" both name an address plus a port; the port
  // changes with every connection, so it must not split the count.
  const withoutPort = value.startsWith("[")
    ? value.slice(1, value.indexOf("]") === -1 ? undefined : value.indexOf("]"))
    : /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)
    ? value.slice(0, value.lastIndexOf(":"))
    : value;
  const bare = withoutPort.split("%")[0];
  if (net.isIPv4(bare)) return bare;
  // Anything unreadable shares one bucket, so junk values cannot each get a
  // fresh allowance.
  if (!net.isIPv6(bare)) return "unreadable";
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
   * @returns {Promise<number | null>} the window the slot was taken in, or
   *   null when this address is over the limit.
   */
  const reserveAttempt = (ip) => {
    const ref = attemptRef(ip);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() || {} : {};
      const windowStart = typeof data.windowStart === "number" ? data.windowStart : 0;
      const expired = now() - windowStart > ATTEMPT_WINDOW_MS;
      const count = expired ? 0 : typeof data.count === "number" ? data.count : 0;
      if (count >= MAX_FAILED_ATTEMPTS) return null;
      const window = expired ? now() : windowStart;
      tx.set(ref, { count: count + 1, windowStart: window });
      return window;
    });
  };

  /**
   * A correct code is not a failed attempt: give the reserved slot back, but
   * only in the window it was taken from. A slot from a window that has since
   * ended must not cancel out a wrong guess in the new one.
   */
  const releaseAttempt = async (ip, window) => {
    const ref = attemptRef(ip);
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const data = snap.data() || {};
        if (data.windowStart !== window) return;
        const count = typeof data.count === "number" ? data.count : 0;
        if (count <= 0) return;
        tx.set(ref, { count: count - 1, windowStart: window });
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

    const active = await loadPasscodeConfig(db, getCodes, warn);
    if (!active.coachReady) {
      warn(
        "coachSignIn refused: COACH_PASSCODE is missing, shorter than " +
          `${MIN_CODE_LENGTH} characters, or too easy to guess. Set a new one.`
      );
      throw new CoachSignInError(
        "failed-precondition",
        "Coach Sign-In Is Not Set Up Yet. Ask Your Admin."
      );
    }

    const window = await reserveAttempt(ip);
    if (window === null) {
      throw new CoachSignInError(
        "resource-exhausted",
        "Too Many Wrong Codes. Wait 15 Minutes And Try Again."
      );
    }

    // Evaluate both so timing does not reveal which code was close.
    const isCoachCode = active.coachMatches(entered);
    const isAdminCode = active.adminMatches(entered) && active.adminEnabled && !isCoachCode;
    if (!isCoachCode && !isAdminCode) {
      // The reserved attempt stays counted.
      throw new CoachSignInError(
        "permission-denied",
        "That Passcode Does Not Match. Check With Your Admin For The Current Coach Code."
      );
    }
    await releaseAttempt(ip, window);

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

    // The account's own record of what it was last granted. Firestore rules
    // read it too: it is how a coach-code sign-in under an admin's name takes
    // admin away from that account's other sessions ("the code typed last
    // decides"), and how "has this account been through here" is known.
    await auth.setCustomUserClaims(uid, { ...existingClaims, coach: true, admin: isAdmin });

    // The list of coaches the app shows. Display only, so a failure here must
    // not stop the coach signing in (for example a document someone padded to
    // Firestore's size limit while the old rules were live).
    try {
      const roleRef = db.collection("roles").doc(uid);
      const roleSnap = await roleRef.get();
      const existing = roleSnap.exists ? roleSnap.data() || {} : {};
      const teamScopes = sanitizeTeamScopes(existing.teamScopes);
      const teamAnchor =
        typeof existing.teamAnchor === "string" && existing.teamAnchor.length <= MAX_TEAM_ID_LENGTH
          ? existing.teamAnchor
          : null;
      const historyKey = isAdmin ? "admin" : "coach";
      await roleRef.set(
        {
          roles,
          teamScopes,
          teamAnchor,
          updatedAt: FieldValue.serverTimestamp(),
          // Shapes from older versions. Clear them so the list of coaches the
          // app shows matches what the server granted.
          role: FieldValue.delete(),
          admin: FieldValue.delete(),
          coach: FieldValue.delete(),
          serverAuth: FieldValue.delete(),
          accessHistory: {
            [historyKey]: {
              roles,
              teamScopes,
              teamAnchor,
              lastUsed: FieldValue.serverTimestamp(),
            },
          },
        },
        { merge: true }
      );
    } catch (err) {
      warn("coachSignIn could not update the roles document; sign-in continues", {
        errorCode: err?.code ?? null,
        errorDetail: err?.message ?? String(err),
      });
    }

    // What actually grants access: claims on THIS sign-in. A session someone
    // else opened on the same account keeps whatever its own sign-in proved.
    const token = await auth.createCustomToken(uid, {
      [STAFF_SESSION_CLAIM]: STAFF_SESSION_VERSION,
      [ADMIN_SESSION_CLAIM]: isAdmin,
    });
    return { token, uid, roles, isAdmin, createdAccount: created };
  };
}

const formatPasscodeStatus = (override, fallback) => ({
  coach: {
    source: isValidStoredHash(override?.coach) ? "custom" : "secret",
    // Whether "View Coach Code" can work: a code from Secret Manager always
    // can; one set in the app only if it was saved with a viewable copy.
    viewable: isValidStoredHash(override?.coach)
      ? isValidSealed(override?.coachView)
      : isUsableCode(normalizeCode(fallback?.coach)),
    viewedAtMs: toMillis(override?.coachViewedAt),
    viewedByName:
      typeof override?.coachViewedByName === "string" && override.coachViewedByName
        ? override.coachViewedByName
        : null,
    configured: isValidStoredHash(override?.coach) || isUsableCode(normalizeCode(fallback?.coach)),
    updatedAtMs: toMillis(override?.coachUpdatedAt),
    updatedByName:
      typeof override?.coachUpdatedByName === "string" && override.coachUpdatedByName
        ? override.coachUpdatedByName
        : null,
  },
  admin: {
    source: isValidStoredHash(override?.admin) ? "custom" : "secret",
    configured: isValidStoredHash(override?.admin) || isUsableCode(normalizeCode(fallback?.admin)),
    updatedAtMs: toMillis(override?.adminUpdatedAt),
    updatedByName:
      typeof override?.adminUpdatedByName === "string" && override.adminUpdatedByName
        ? override.adminUpdatedByName
        : null,
  },
});

const explainUnusableCode = (label, raw) => {
  const code = normalizeCode(raw);
  if (code.length < MIN_CODE_LENGTH) {
    return `${label} Must Be At Least ${MIN_CODE_LENGTH} Characters.`;
  }
  if (code.length > MAX_TYPABLE_CODE_LENGTH) {
    return `${label} Must Be ${MAX_TYPABLE_CODE_LENGTH} Characters Or Fewer.`;
  }
  if (!/[A-Z]/.test(code) || !/[0-9]/.test(code)) {
    return `${label} Must Include Both Letters And Numbers.`;
  }
  if (/^(.)\1*$/.test(code) || GUESSABLE_CODES.has(code)) {
    return `${label} Is Too Easy To Guess. Pick Something Less Common.`;
  }
  return `${label} Is Not Valid.`;
};

/**
 * Admin-only handler to inspect status of or rotate the shared coach/admin
 * sign-in codes from the in-app Team Admin screen.
 *
 * Mirrors firestore.rules `isAdmin()` AND checks live Auth custom claims so a
 * downgraded account is rejected immediately without waiting for token expiry.
 */
function createManageStaffCodes({
  auth,
  db,
  FieldValue,
  getCodes,
  getViewKey = () => "",
  now = Date.now,
  warn = () => {},
}) {
  const readViewKey = () => {
    try {
      return deriveViewKey(getViewKey());
    } catch {
      return null;
    }
  };

  const assertVerifiedAdmin = async (authContext) => {
    const uid = authContext?.uid;
    const token = authContext?.token;
    const isAdminSession =
      typeof uid === "string" &&
      uid.length > 0 &&
      token?.firebase?.sign_in_provider === "custom" &&
      token?.[STAFF_SESSION_CLAIM] === STAFF_SESSION_VERSION &&
      token?.coach === true &&
      token?.admin === true &&
      token?.[ADMIN_SESSION_CLAIM] === true;
    if (!isAdminSession) {
      throw new CoachSignInError(
        "permission-denied",
        "Admin Access Is Required To Manage Sign-In Codes."
      );
    }

    let userRecord;
    try {
      userRecord = await auth.getUser(uid);
    } catch (err) {
      throw new CoachSignInError(
        "permission-denied",
        "Admin Access Is Required To Manage Sign-In Codes."
      );
    }
    const claims = userRecord?.customClaims || {};
    if (userRecord?.disabled === true || claims.coach !== true || claims.admin !== true) {
      throw new CoachSignInError(
        "permission-denied",
        "Your Account No Longer Has Admin Access. Sign In Again With The Admin Code."
      );
    }
    return {
      uid,
      displayName: sanitizeName(userRecord.displayName) || userRecord.email || uid,
    };
  };

  return async function manageStaffCodes(data, context = {}) {
    const admin = await assertVerifiedAdmin(context.auth);
    const action = typeof data?.action === "string" ? data.action.trim().toLowerCase() : "status";
    const docRef = db.collection(SERVER_CONFIG_COLLECTION).doc(PASSCODES_DOC_ID);

    if (action === "status") {
      const snap = await docRef.get();
      const override = snap.exists ? snap.data() || {} : {};
      return { status: formatPasscodeStatus(override, getCodes()) };
    }

    if (action === "viewcoach") {
      // Read and record in one transaction: the code shown is the one the
      // record sits beside, and no code is shown without a record of who looked.
      const viewKey = readViewKey();
      const timestamp = now();
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const override = snap.exists ? snap.data() || {} : {};
        let code = "";
        if (isValidStoredHash(override.coach)) {
          code = openCoachCode(override.coachView, override.coach, viewKey) || "";
        } else {
          const secretCoach = normalizeCode(getCodes()?.coach);
          code = isUsableCode(secretCoach) ? secretCoach : "";
        }
        if (!code) return null;
        const nextDoc = {
          ...override,
          coachViewedAt: timestamp,
          coachViewedBy: admin.uid,
          coachViewedByName: admin.displayName,
        };
        tx.set(docRef, nextDoc);
        // Append-only trail (server only: no rule opens this collection).
        tx.set(db.collection(CODE_VIEWS_COLLECTION).doc(`${timestamp}-${admin.uid}`), {
          action: "viewCoach",
          at: timestamp,
          uid: admin.uid,
          name: admin.displayName,
        });
        return { code, nextDoc };
      });
      if (!result) {
        throw new CoachSignInError(
          "failed-precondition",
          "The Current Coach Code Cannot Be Shown. Set A New Coach Code Below And It Will Be Viewable From Then On."
        );
      }
      warn("manageStaffCodes: coach code viewed", { uid: admin.uid });
      return {
        coachCode: result.code,
        status: formatPasscodeStatus(result.nextDoc, getCodes()),
      };
    }

    if (action !== "update") {
      throw new CoachSignInError("invalid-argument", "Unknown Action.");
    }

    const rawCoach = typeof data?.coachCode === "string" ? data.coachCode.trim() : "";
    const rawAdmin = typeof data?.adminCode === "string" ? data.adminCode.trim() : "";
    if (!rawCoach && !rawAdmin) {
      throw new CoachSignInError(
        "invalid-argument",
        "Enter A New Coach Code, A New Admin Code, Or Both."
      );
    }

    const nextCoach = rawCoach ? normalizeCode(rawCoach) : "";
    const nextAdmin = rawAdmin ? normalizeCode(rawAdmin) : "";

    if (nextCoach && !isUsableCode(nextCoach)) {
      throw new CoachSignInError("invalid-argument", explainUnusableCode("Coach Code", rawCoach));
    }
    if (nextAdmin && !isUsableCode(nextAdmin)) {
      throw new CoachSignInError("invalid-argument", explainUnusableCode("Admin Code", rawAdmin));
    }
    if (nextCoach && nextAdmin && codesMatch(nextCoach, nextAdmin)) {
      throw new CoachSignInError(
        "invalid-argument",
        "Coach Code And Admin Code Must Be Different."
      );
    }

    const nextCoachHash = nextCoach ? hashCode(nextCoach) : null;
    const nextAdminHash = nextAdmin ? hashCode(nextAdmin) : null;

    const updatedDoc = await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const currentOverride = snap.exists ? snap.data() || {} : {};
      const active = buildPasscodeMatchers(currentOverride, getCodes(), warn);

      // Prevent updating one code so that it collides with the other active code.
      if (nextCoach && !nextAdmin && active.adminEnabled && active.adminMatches(nextCoach)) {
        throw new CoachSignInError(
          "invalid-argument",
          "Coach Code Cannot Match The Current Admin Code."
        );
      }
      if (nextAdmin && !nextCoach && active.coachReady && active.coachMatches(nextAdmin)) {
        throw new CoachSignInError(
          "invalid-argument",
          "Admin Code Cannot Match The Current Coach Code."
        );
      }

      const timestamp = now();
      const nextDoc = {
        ...currentOverride,
        updatedAt: FieldValue.serverTimestamp(),
        updatedAtMs: timestamp,
        updatedBy: admin.uid,
        updatedByName: admin.displayName,
      };
      if (nextCoachHash) {
        nextDoc.coach = nextCoachHash;
        // "Last viewed" belongs to the old code.
        delete nextDoc.coachViewedAt;
        delete nextDoc.coachViewedBy;
        delete nextDoc.coachViewedByName;
        const viewKey = readViewKey();
        if (viewKey) {
          nextDoc.coachView = sealCoachCode(nextCoach, nextCoachHash, viewKey);
        } else {
          // Sign-in still works; only "View Coach Code" will not.
          delete nextDoc.coachView;
          warn("manageStaffCodes: STAFF_CODE_KEY is not set, so the new coach code cannot be viewed later");
        }
        nextDoc.coachUpdatedAt = timestamp;
        nextDoc.coachUpdatedBy = admin.uid;
        nextDoc.coachUpdatedByName = admin.displayName;
      }
      if (nextAdminHash) {
        nextDoc.admin = nextAdminHash;
        nextDoc.adminUpdatedAt = timestamp;
        nextDoc.adminUpdatedBy = admin.uid;
        nextDoc.adminUpdatedByName = admin.displayName;
      }

      tx.set(docRef, nextDoc);
      return nextDoc;
    });

    return {
      updated: { coach: Boolean(nextCoach), admin: Boolean(nextAdmin) },
      status: formatPasscodeStatus(updatedDoc, getCodes()),
    };
  };
}

module.exports = {
  ADMIN_SESSION_CLAIM,
  STAFF_SESSION_CLAIM,
  STAFF_SESSION_VERSION,
  ATTEMPTS_COLLECTION,
  SERVER_CONFIG_COLLECTION,
  PASSCODES_DOC_ID,
  CODE_VIEWS_COLLECTION,
  ATTEMPT_WINDOW_MS,
  MAX_FAILED_ATTEMPTS,
  MIN_CODE_LENGTH,
  CoachSignInError,
  buildCoachEmail,
  clientAddressFromRequest,
  createCoachSignIn,
  createManageStaffCodes,
  hashCode,
  isUsableCode,
  normalizeCode,
  rateLimitBucket,
  verifyHashedCode,
};
