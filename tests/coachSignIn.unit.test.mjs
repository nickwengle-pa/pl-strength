// Things the emulator cannot show: the live project refusing to sign a token,
// badly chosen codes in Secret Manager, and how the caller's address is read.
// Uses in-memory fakes, no emulator.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  MAX_FAILED_ATTEMPTS,
  clientAddressFromRequest,
  createCoachSignIn,
  isUsableCode,
  rateLimitBucket,
} = require("../firebase-functions/coachSignIn.js");

/** Just enough of the Admin SDK for coachSignIn, recording what it was asked to do. */
const makeWorld = ({ users = {}, tokenError = null } = {}) => {
  const calls = [];
  const docs = new Map();
  const byEmail = new Map(Object.entries(users));
  const notFound = () => Object.assign(new Error("no user"), { code: "auth/user-not-found" });
  const auth = {
    getUserByEmail: async (email) => {
      if (!byEmail.has(email)) throw notFound();
      return byEmail.get(email);
    },
    createUser: async ({ email }) => {
      const user = { uid: `uid-${byEmail.size + 1}`, email };
      byEmail.set(email, user);
      calls.push("createUser");
      return user;
    },
    updateUser: async (uid) => calls.push(`updateUser:${uid}`),
    setCustomUserClaims: async (uid, claims) => {
      calls.push(`claims:${uid}:${JSON.stringify(claims)}`);
    },
    createCustomToken: async (uid) => {
      if (tokenError) throw tokenError;
      return `token-for-${uid}`;
    },
  };
  const ref = (path) => ({
    path,
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    set: async (data) => {
      calls.push(`set:${path}`);
      docs.set(path, data);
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
  const make = (codes) =>
    createCoachSignIn({
      auth,
      db,
      FieldValue: { serverTimestamp: () => "ts", delete: () => "del" },
      getCodes: () => codes,
      warn: (message) => warnings.push(message),
    });
  return { calls, docs, make, warnings };
};

const GOOD = { coach: "RIGHTCODE", admin: "ADMINCODE" };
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
      world.make(GOOD)(pat("rightcode"), { ip: "1.2.3.4" }),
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
    const result = await world.make(GOOD)(pat("ADMINCODE"), { ip: "1.2.3.4" });
    assert.deepEqual(result.roles, ["admin", "coach"]);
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
    await world.make(GOOD)(pat("RIGHTCODE"), { ip: "1.2.3.4" });
    assert.deepEqual(world.calls, ['claims:seen:{"coach":true,"admin":false}', "set:roles/seen"]);
  });

  test("a marker in the role document does not stop the password being replaced", async () => {
    const world = makeWorld({ users: { "coach-patcoach@pl.strength": { uid: "forged" } } });
    world.docs.set("roles/forged", { roles: ["admin", "coach"], serverAuth: true });
    await world.make(GOOD)(pat("RIGHTCODE"), { ip: "1.2.3.4" });
    assert.equal(world.calls[0], "updateUser:forged");
  });

  test("a coach code that is too short or too obvious switches sign-in off", async () => {
    for (const coach of ["", "2468", "ABCDE", "123456", "AAAAAA", "password"]) {
      const world = makeWorld();
      await assert.rejects(
        world.make({ coach, admin: "ADMINCODE" })(pat(coach || "x"), { ip: "1.2.3.4" }),
        coded("failed-precondition"),
        `coach code ${JSON.stringify(coach)} should be refused`
      );
      assert.deepEqual(world.calls, []);
      assert.equal(world.warnings.length, 1);
    }
  });

  test("if both codes are the same, nobody becomes admin", async () => {
    const world = makeWorld();
    const result = await world.make({ coach: "SAMECODE", admin: "samecode" })(pat("SAMECODE"), {
      ip: "1.2.3.4",
    });
    assert.deepEqual(result.roles, ["coach"]);
    assert.equal(result.isAdmin, false);
    assert.match(world.warnings.join("\n"), /ADMIN_COACH_PASSCODE is ignored/);
  });

  test("a weak admin code grants nothing, and coach sign-in carries on", async () => {
    const world = makeWorld();
    const signIn = world.make({ coach: "RIGHTCODE", admin: "123456" });
    await assert.rejects(signIn(pat("123456"), { ip: "1.2.3.4" }), coded("permission-denied"));
    assert.deepEqual((await signIn(pat("RIGHTCODE"), { ip: "1.2.3.4" })).roles, ["coach"]);
  });

  test("wrong codes are counted per network, and a correct code is not counted", async () => {
    const world = makeWorld();
    const signIn = world.make(GOOD);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i += 1) {
      await assert.rejects(signIn(pat("NOPE"), { ip: "1.2.3.4" }), coded("permission-denied"));
    }
    for (let i = 0; i < 5; i += 1) await signIn(pat("RIGHTCODE"), { ip: "1.2.3.4" });
    await assert.rejects(signIn(pat("NOPE"), { ip: "1.2.3.4" }), coded("permission-denied"));
    await assert.rejects(signIn(pat("RIGHTCODE"), { ip: "1.2.3.4" }), coded("resource-exhausted"));
    // Another network is unaffected.
    await signIn(pat("RIGHTCODE"), { ip: "5.6.7.8" });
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
      signIn(pat("RIGHTCODE"), { ip: "2001:db8:1:2:ffff:ffff:ffff:ffff" }),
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
  });
});
