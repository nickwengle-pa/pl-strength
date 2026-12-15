// Things the emulator cannot show: the live project refusing to sign a token,
// badly chosen codes in Secret Manager, and how the caller's address is read.
// Uses in-memory fakes, no emulator.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  ADMIN_SESSION_CLAIM,
  ATTEMPT_WINDOW_MS,
  CODE_VIEWS_COLLECTION,
  MAX_FAILED_ATTEMPTS,
  PASSCODES_DOC_ID,
  SERVER_CONFIG_COLLECTION,
  STAFF_SESSION_CLAIM,
  STAFF_SESSION_VERSION,
  clientAddressFromRequest,
  createCoachSignIn,
  createManageStaffCodes,
  isUsableCode,
  rateLimitBucket,
} = require("../firebase-functions/coachSignIn.js");

/** Just enough of the Admin SDK for coachSignIn, recording what it was asked to do. */
const makeWorld = ({ users = {}, tokenError = null, rolesWriteError = null } = {}) => {
  const calls = [];
  const docs = new Map();
  const byEmail = new Map(Object.entries(users));
  const byUid = new Map(Object.values(users).map((user) => [user.uid, user]));
  const notFound = () => Object.assign(new Error("no user"), { code: "auth/user-not-found" });
  const auth = {
    getUser: async (uid) => {
      if (!byUid.has(uid)) throw notFound();
      return byUid.get(uid);
    },
    getUserByEmail: async (email) => {
      if (!byEmail.has(email)) throw notFound();
      return byEmail.get(email);
    },
    createUser: async ({ email, displayName }) => {
      const user = { uid: `uid-${byEmail.size + 1}`, email, displayName };
      byEmail.set(email, user);
      byUid.set(user.uid, user);
      calls.push("createUser");
      return user;
    },
    updateUser: async (uid) => calls.push(`updateUser:${uid}`),
    setCustomUserClaims: async (uid, claims) => {
      calls.push(`claims:${uid}:${JSON.stringify(claims)}`);
    },
    createCustomToken: async (uid, claims) => {
      if (tokenError) throw tokenError;
      return `token-for-${uid}:${JSON.stringify(claims ?? null)}`;
    },
  };
  const ref = (path) => ({
    path,
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    set: async (data, options) => {
      if (rolesWriteError && path.startsWith("roles/")) throw rolesWriteError;
      calls.push(`set:${path}`);
      docs.set(path, options?.merge ? { ...(docs.get(path) || {}), ...data } : data);
    },
  });
  const db = {
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`) }),
    runTransaction: async (fn) =>
      fn({
        get: (r) => r.get(),
        set: (r, data) => docs.set(r.path, data),
      }),
  };
  const warnings = [];
  const clock = { now: 1_000_000 };
  const make = (codes) =>
    createCoachSignIn({
      auth,
      db,
      FieldValue: { serverTimestamp: () => "ts", delete: () => "del" },
      getCodes: () => codes,
      now: () => clock.now,
      warn: (message) => warnings.push(message),
    });
  const makeManage = (codes, viewKey = "") =>
    createManageStaffCodes({
      auth,
      db,
      FieldValue: { serverTimestamp: () => "ts", delete: () => "del" },
      getCodes: () => codes,
      getViewKey: () => viewKey,
      now: () => clock.now,
      warn: (message) => warnings.push(message),
    });
  return { calls, clock, db, docs, make, makeManage, warnings };
};

const GOOD = { coach: "RIGHTCODE7", admin: "ADMINCODE42" };
const pat = (code) => ({ firstName: "Pat", lastName: "Coach", code });
const coded = (code) => (err) => err.code === code;

describe("coachSignIn with fakes", () => {
  test("if the project cannot sign tokens, an existing coach's account is left untouched", async () => {
    const tokenError = Object.assign(new Error("Permission iam.serviceAccounts.signBlob denied"), {
      code: "auth/insufficient-permission",
    });
    const world = makeWorld({
      users: { "coach-patcoach@pl.strength": { uid: "legacy-coach" } },
      tokenError,
    });
    await assert.rejects(
      world.make(GOOD)(pat("rightcode7"), { ip: "1.2.3.4" }),
      coded("auth/insufficient-permission")
    );
    assert.deepEqual(
      world.calls,
      [],
      "no password change, no claims and no role write before the token is proven"
    );
  });

  test("the role is put on the account before the role document, and the password is replaced first", async () => {
    const world = makeWorld({ users: { "coach-patcoach@pl.strength": { uid: "legacy" } } });
    const result = await world.make(GOOD)(pat("ADMINCODE42"), { ip: "1.2.3.4" });
    assert.deepEqual(result.roles, ["admin", "coach"]);
    assert.equal(result.token, 'token-for-legacy:{"staffSession":2,"adminSession":true}');
    assert.deepEqual(world.calls, [
      "updateUser:legacy",
      'claims:legacy:{"coach":true,"admin":true}',
      "set:roles/legacy",
    ]);
  });

  test("the password is replaced only once per account, decided by the account's own claim", async () => {
    const world = makeWorld({
      users: {
        "coach-patcoach@pl.strength": { uid: "seen", customClaims: { coach: true, admin: true } },
      },
    });
    world.docs.set("roles/seen", { roles: ["admin", "coach"], serverAuth: true });
    await world.make(GOOD)(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    assert.deepEqual(world.calls, ['claims:seen:{"coach":true,"admin":false}', "set:roles/seen"]);
  });

  test("a marker in the role document does not stop the password being replaced", async () => {
    const world = makeWorld({ users: { "coach-patcoach@pl.strength": { uid: "forged" } } });
    world.docs.set("roles/forged", { roles: ["admin", "coach"], serverAuth: true });
    await world.make(GOOD)(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    assert.equal(world.calls[0], "updateUser:forged");
  });

  test("a coach code that is too short or too obvious switches sign-in off", async () => {
    for (const coach of ["", "2468", "ABCDE", "123456", "AAAAAA", "password", "839201", "TIGERS"]) {
      const world = makeWorld();
      await assert.rejects(
        world.make({ coach, admin: "ADMINCODE42" })(pat(coach || "x"), { ip: "1.2.3.4" }),
        coded("failed-precondition"),
        `coach code ${JSON.stringify(coach)} should be refused`
      );
      assert.deepEqual(world.calls, []);
      assert.equal(world.warnings.length, 1);
    }
  });

  test("if both codes are the same, nobody becomes admin", async () => {
    const world = makeWorld();
    const result = await world.make({ coach: "SAMECODE9", admin: "samecode9" })(pat("SAMECODE9"), {
      ip: "1.2.3.4",
    });
    assert.deepEqual(result.roles, ["coach"]);
    assert.equal(result.isAdmin, false);
    assert.match(world.warnings.join("\n"), /ADMIN_COACH_PASSCODE is ignored/);
  });

  test("a weak admin code grants nothing, and coach sign-in carries on", async () => {
    const world = makeWorld();
    const signIn = world.make({ coach: "RIGHTCODE7", admin: "123456" });
    await assert.rejects(signIn(pat("123456"), { ip: "1.2.3.4" }), coded("permission-denied"));
    assert.deepEqual((await signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" })).roles, ["coach"]);
  });

  test("the coach code gives a sign-in token that is not an admin session", async () => {
    const world = makeWorld();
    const result = await world.make(GOOD)(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    assert.match(result.token, /:\{"staffSession":2,"adminSession":false\}$/);
  });

  test("a roles document that cannot be written does not stop the sign-in", async () => {
    const world = makeWorld({
      rolesWriteError: Object.assign(new Error("Document too large"), { code: "invalid-argument" }),
    });
    const result = await world.make(GOOD)(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    assert.ok(result.token);
    assert.match(world.warnings.join("\n"), /could not update the roles document/);
  });

  test("only short team ids, and at most 20, are copied from the roles document", async () => {
    const world = makeWorld({ users: { "coach-patcoach@pl.strength": { uid: "c1", customClaims: { coach: true } } } });
    world.docs.set("roles/c1", {
      teamScopes: ["football-varsity", "x".repeat(500), 7, ...Array.from({ length: 30 }, (_, i) => `t${i}`)],
      teamAnchor: "y".repeat(500),
    });
    await world.make(GOOD)(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    const written = world.docs.get("roles/c1");
    assert.equal(written.teamScopes.length, 20);
    assert.equal(written.teamScopes[0], "football-varsity");
    assert.ok(written.teamScopes.every((team) => typeof team === "string" && team.length <= 64));
    assert.equal(written.teamAnchor, null);
  });

  test("a locked network is let back in when the 15 minutes are up", async () => {
    const world = makeWorld();
    const signIn = world.make(GOOD);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      await assert.rejects(signIn(pat("NOPE"), { ip: "1.2.3.4" }), coded("permission-denied"));
    }
    await assert.rejects(signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" }), coded("resource-exhausted"));
    world.clock.now += ATTEMPT_WINDOW_MS + 1;
    assert.deepEqual((await signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" })).roles, ["coach"]);
  });

  test("a correct sign-in that finishes after the window rolled over does not cancel a new wrong guess", async () => {
    const world = makeWorld();
    const signIn = world.make(GOOD);
    // Between this sign-in taking its slot and giving it back, the window
    // ends and a wrong guess opens a new one.
    const original = world.db.runTransaction;
    let transactions = 0;
    world.db.runTransaction = async (fn) => {
      transactions += 1;
      if (transactions === 2) {
        const [path] = [...world.docs.keys()].filter((key) => key.startsWith("coachSignInAttempts/"));
        world.clock.now += ATTEMPT_WINDOW_MS + 1;
        world.docs.set(path, { count: 1, windowStart: world.clock.now });
      }
      return original(fn);
    };
    await signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    const [path] = [...world.docs.keys()].filter((key) => key.startsWith("coachSignInAttempts/"));
    assert.equal(world.docs.get(path).count, 1, "the new window's wrong guess is still counted");
  });

  test("wrong codes are counted per network, and a correct code is not counted", async () => {
    const world = makeWorld();
    const signIn = world.make(GOOD);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i += 1) {
      await assert.rejects(signIn(pat("NOPE"), { ip: "1.2.3.4" }), coded("permission-denied"));
    }
    for (let i = 0; i < 5; i += 1) await signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" });
    await assert.rejects(signIn(pat("NOPE"), { ip: "1.2.3.4" }), coded("permission-denied"));
    await assert.rejects(signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" }), coded("resource-exhausted"));
    // Another network is unaffected.
    await signIn(pat("RIGHTCODE7"), { ip: "5.6.7.8" });
  });

  test("hopping around inside one IPv6 network does not reset the count", async () => {
    const world = makeWorld();
    const signIn = world.make(GOOD);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      await assert.rejects(
        signIn(pat("NOPE"), { ip: `2001:db8:1:2::${(i + 1).toString(16)}` }),
        coded("permission-denied")
      );
    }
    await assert.rejects(
      signIn(pat("RIGHTCODE7"), { ip: "2001:db8:1:2:ffff:ffff:ffff:ffff" }),
      coded("resource-exhausted")
    );
  });
});

describe("reading the caller's address", () => {
  test("the caller's own X-Forwarded-For entries are ignored; only the last one counts", () => {
    assert.equal(
      clientAddressFromRequest({ headers: { "x-forwarded-for": "9.9.9.9, 8.8.8.8, 203.0.113.7" } }),
      "203.0.113.7"
    );
    assert.equal(
      clientAddressFromRequest({ headers: { "x-forwarded-for": ["9.9.9.9", "203.0.113.7"] } }),
      "203.0.113.7"
    );
  });

  test("without the header it falls back to the connection's address", () => {
    assert.equal(
      clientAddressFromRequest({ headers: {}, socket: { remoteAddress: "127.0.0.1" } }),
      "127.0.0.1"
    );
    assert.equal(clientAddressFromRequest(undefined), "");
  });

  test("addresses are grouped the way people actually hold them", () => {
    assert.equal(rateLimitBucket("1.2.3.4"), "1.2.3.4");
    assert.equal(rateLimitBucket("::ffff:1.2.3.4"), "1.2.3.4");
    assert.equal(rateLimitBucket("2001:DB8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
    assert.equal(rateLimitBucket("2001:db8:1:2::1"), "2001:db8:1:2::/64");
    assert.notEqual(rateLimitBucket("2001:db8:1:3::1"), rateLimitBucket("2001:db8:1:2::1"));
    assert.equal(rateLimitBucket(""), "unknown");
  });

  test("code strength", () => {
    assert.equal(isUsableCode("TIGERS26"), true);
    assert.equal(isUsableCode("ABCDE"), false);
    assert.equal(isUsableCode("111111"), false);
    assert.equal(isUsableCode("123456"), false);
    // The sign-in box takes 32 characters; a longer code could never be typed.
    assert.equal(isUsableCode("A1".repeat(16)), true);
    assert.equal(isUsableCode("A1".repeat(16) + "B"), false);
  });
});

describe("manageStaffCodes (admin in-app code rotation)", () => {
  const adminSession = (uid = "admin-1", overrides = {}) => ({
    uid,
    token: {
      firebase: { sign_in_provider: "custom" },
      [STAFF_SESSION_CLAIM]: STAFF_SESSION_VERSION,
      coach: true,
      admin: true,
      [ADMIN_SESSION_CLAIM]: true,
      ...overrides,
    },
  });

  const makeAdminWorld = (extraUsers = {}) =>
    makeWorld({
      users: {
        "coach-headcoach@pl.strength": {
          uid: "admin-1",
          email: "coach-headcoach@pl.strength",
          displayName: "Head Coach",
          customClaims: { coach: true, admin: true },
        },
        ...extraUsers,
      },
    });

  test("rejects signed-out, athlete, coach-only, non-adminSession, and downgraded callers", async () => {
    const world = makeAdminWorld({
      "coach-downgraded@pl.strength": {
        uid: "downgraded",
        email: "coach-downgraded@pl.strength",
        customClaims: { coach: true, admin: false },
      },
    });
    const manage = world.makeManage(GOOD);

    await assert.rejects(manage({ action: "status" }, {}), coded("permission-denied"));
    await assert.rejects(
      manage({ action: "status" }, { auth: adminSession("admin-1", { firebase: { sign_in_provider: "password" } }) }),
      coded("permission-denied")
    );
    await assert.rejects(
      manage({ action: "status" }, { auth: adminSession("admin-1", { [ADMIN_SESSION_CLAIM]: false }) }),
      coded("permission-denied")
    );
    await assert.rejects(
      manage({ action: "status" }, { auth: adminSession("admin-1", { admin: false }) }),
      coded("permission-denied")
    );
    await assert.rejects(
      manage({ action: "status" }, { auth: adminSession("downgraded") }),
      coded("permission-denied")
    );
  });

  test("admin updates coach and admin codes as salted hashes, and coachSignIn enforces them immediately", async () => {
    const world = makeAdminWorld();
    const signIn = world.make(GOOD);
    const manage = world.makeManage(GOOD);

    const before = await manage({ action: "status" }, { auth: adminSession() });
    assert.equal(before.status.coach.source, "secret");
    assert.equal(before.status.admin.source, "secret");

    // Update coach code only; admin secret must continue working and old coach secret must stop.
    const step1 = await manage(
      { action: "update", coachCode: "dragons27" },
      { auth: adminSession() }
    );
    assert.deepEqual(step1.updated, { coach: true, admin: false });
    assert.equal(step1.status.coach.source, "custom");
    assert.equal(step1.status.coach.updatedByName, "Head Coach");
    assert.equal(step1.status.admin.source, "secret");

    // Stored doc never holds plaintext codes.
    const stored = world.docs.get(`${SERVER_CONFIG_COLLECTION}/${PASSCODES_DOC_ID}`);
    assert.ok(stored?.coach?.salt && stored?.coach?.hash);
    assert.equal(JSON.stringify(stored).includes("DRAGONS27"), false);

    await assert.rejects(signIn(pat("RIGHTCODE7"), { ip: "1.2.3.4" }), coded("permission-denied"));
    const coachRes = await signIn(pat("DRAGONS27"), { ip: "1.2.3.4" });
    assert.deepEqual(coachRes.roles, ["coach"]);
    const adminStillWorks = await signIn(pat("ADMINCODE42"), { ip: "1.2.3.4" });
    assert.deepEqual(adminStillWorks.roles, ["admin", "coach"]);

    // Update admin code only; coach override stays intact and old admin secret stops working.
    const step2 = await manage(
      { action: "update", adminCode: "BossKey99" },
      { auth: adminSession() }
    );
    assert.deepEqual(step2.updated, { coach: false, admin: true });
    assert.equal(step2.status.coach.source, "custom");
    assert.equal(step2.status.admin.source, "custom");

    await assert.rejects(signIn(pat("ADMINCODE42"), { ip: "1.2.3.4" }), coded("permission-denied"));
    assert.deepEqual((await signIn(pat("dragons27"), { ip: "1.2.3.4" })).roles, ["coach"]);
    assert.deepEqual((await signIn(pat("bosskey99"), { ip: "1.2.3.4" })).roles, ["admin", "coach"]);
  });

  test("rejects weak codes and coach/admin collisions against both new and existing codes", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage(GOOD);

    await assert.rejects(manage({ action: "update" }, { auth: adminSession() }), coded("invalid-argument"));
    await assert.rejects(
      manage({ action: "update", coachCode: "SHORT" }, { auth: adminSession() }),
      coded("invalid-argument")
    );
    await assert.rejects(
      manage({ action: "update", coachCode: "COACH123" }, { auth: adminSession() }),
      coded("invalid-argument")
    );
    await assert.rejects(
      manage({ action: "update", coachCode: "NEWCODE9", adminCode: "newcode9" }, { auth: adminSession() }),
      coded("invalid-argument")
    );
    // Colliding with current Secret Manager admin code
    await assert.rejects(
      manage({ action: "update", coachCode: "ADMINCODE42" }, { auth: adminSession() }),
      coded("invalid-argument")
    );
    // Colliding with current Secret Manager coach code
    await assert.rejects(
      manage({ action: "update", adminCode: "RIGHTCODE7" }, { auth: adminSession() }),
      coded("invalid-argument")
    );
    // Colliding with a previously rotated custom hash
    await manage({ action: "update", coachCode: "NEWCOACH27" }, { auth: adminSession() });
    await assert.rejects(
      manage({ action: "update", adminCode: "newcoach27" }, { auth: adminSession() }),
      coded("invalid-argument")
    );
  });
  const VIEW_KEY = "a-long-random-view-key-for-tests";

  test("an admin can view a coach code that comes from Secret Manager, and the look is recorded", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage({ coach: "rightcode7", admin: "ADMINCODE42" }, VIEW_KEY);

    const status = await manage({ action: "status" }, { auth: adminSession() });
    assert.equal(status.status.coach.viewable, true);

    world.clock.now = 2_000_000;
    const res = await manage({ action: "viewCoach" }, { auth: adminSession() });
    assert.equal(res.coachCode, "RIGHTCODE7");
    assert.equal(res.status.coach.viewedByName, "Head Coach");
    assert.equal(res.status.coach.viewedAtMs, 2_000_000);
    assert.equal(JSON.stringify(res).includes("ADMINCODE42"), false);
    const stored = world.docs.get(`${SERVER_CONFIG_COLLECTION}/${PASSCODES_DOC_ID}`);
    assert.equal(stored.coachViewedBy, "admin-1");
    assert.deepEqual(world.docs.get(`${CODE_VIEWS_COLLECTION}/2000000-admin-1`), {
      action: "viewCoach",
      at: 2_000_000,
      uid: "admin-1",
      name: "Head Coach",
    });
    // A view record alone must not turn the coach code into a custom one.
    assert.equal((await manage({ action: "status" }, { auth: adminSession() })).status.coach.source, "secret");
  });

  test("only a verified admin session can view the coach code", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage(GOOD, VIEW_KEY);
    await assert.rejects(manage({ action: "viewCoach" }, {}), coded("permission-denied"));
    await assert.rejects(
      manage({ action: "viewCoach" }, { auth: adminSession("admin-1", { [ADMIN_SESSION_CLAIM]: false }) }),
      coded("permission-denied")
    );
    await assert.rejects(
      manage({ action: "viewCoach" }, { auth: adminSession("admin-1", { firebase: { sign_in_provider: "password" } }) }),
      coded("permission-denied")
    );
  });

  test("a coach code set in the app is stored sealed, never in plain text, and can be viewed", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage(GOOD, VIEW_KEY);
    const signIn = world.make(GOOD);

    await manage({ action: "update", coachCode: "dragons27" }, { auth: adminSession() });
    const stored = world.docs.get(`${SERVER_CONFIG_COLLECTION}/${PASSCODES_DOC_ID}`);
    assert.ok(stored.coachView?.data);
    assert.equal(JSON.stringify(stored).includes("DRAGONS27"), false);
    assert.equal(JSON.stringify(stored).includes("dragons27"), false);

    const res = await manage({ action: "viewCoach" }, { auth: adminSession() });
    assert.equal(res.coachCode, "DRAGONS27");
    assert.equal(res.status.coach.viewable, true);

    // Changing only the admin code keeps the coach copy; the admin code is never sealed.
    await manage({ action: "update", adminCode: "BossKey99" }, { auth: adminSession() });
    const after = world.docs.get(`${SERVER_CONFIG_COLLECTION}/${PASSCODES_DOC_ID}`);
    assert.equal(after.adminView, undefined);
    assert.equal((await manage({ action: "viewCoach" }, { auth: adminSession() })).coachCode, "DRAGONS27");
    assert.deepEqual((await signIn(pat("dragons27"), { ip: "1.2.3.4" })).roles, ["coach"]);
  });

  test("without the key, codes still change and sign-in works, but the coach code cannot be viewed", async () => {
    const world = makeAdminWorld();
    const withKey = world.makeManage(GOOD, VIEW_KEY);
    const noKey = world.makeManage(GOOD, "");
    const signIn = world.make(GOOD);

    await withKey({ action: "update", coachCode: "OLDCOACH27" }, { auth: adminSession() });
    const res = await noKey({ action: "update", coachCode: "NEWCOACH27" }, { auth: adminSession() });
    assert.equal(res.status.coach.viewable, false);
    // The copy of the old code is gone, so it can never be shown as the current one.
    const stored = world.docs.get(`${SERVER_CONFIG_COLLECTION}/${PASSCODES_DOC_ID}`);
    assert.equal(stored.coachView, undefined);
    await assert.rejects(withKey({ action: "viewCoach" }, { auth: adminSession() }), coded("failed-precondition"));
    assert.deepEqual((await signIn(pat("newcoach27"), { ip: "1.2.3.4" })).roles, ["coach"]);
  });

  test("a sealed copy does not open with another key or next to another code's hash", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage(GOOD, VIEW_KEY);
    await manage({ action: "update", coachCode: "DRAGONS27" }, { auth: adminSession() });

    const otherKey = world.makeManage(GOOD, "some-other-long-view-key-0123456789abcdef");
    await assert.rejects(otherKey({ action: "viewCoach" }, { auth: adminSession() }), coded("failed-precondition"));

    const path = `${SERVER_CONFIG_COLLECTION}/${PASSCODES_DOC_ID}`;
    const sealed = world.docs.get(path).coachView;
    await manage({ action: "update", coachCode: "TIGERS2027" }, { auth: adminSession() });
    // Put the old copy back beside the new hash: it must not open.
    world.docs.set(path, { ...world.docs.get(path), coachView: sealed });
    await assert.rejects(manage({ action: "viewCoach" }, { auth: adminSession() }), coded("failed-precondition"));
  });
  test("a new coach code clears the old code's 'last viewed' note", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage(GOOD, VIEW_KEY);
    await manage({ action: "viewCoach" }, { auth: adminSession() });
    const res = await manage({ action: "update", coachCode: "TIGERS2027" }, { auth: adminSession() });
    assert.equal(res.status.coach.viewedAtMs, null);
    assert.equal(res.status.coach.viewedByName, null);
  });

  test("a disabled admin account cannot view the code", async () => {
    const world = makeWorld({
      users: {
        "coach-gone@pl.strength": {
          uid: "admin-1",
          email: "coach-gone@pl.strength",
          disabled: true,
          customClaims: { coach: true, admin: true },
        },
      },
    });
    const manage = world.makeManage(GOOD, VIEW_KEY);
    await assert.rejects(manage({ action: "viewCoach" }, { auth: adminSession() }), coded("permission-denied"));
  });

  test("a short view key is treated as no key", async () => {
    const world = makeAdminWorld();
    const manage = world.makeManage(GOOD, "too-short-key-123");
    const res = await manage({ action: "update", coachCode: "TIGERS2027" }, { auth: adminSession() });
    assert.equal(res.status.coach.viewable, false);
  });
});
