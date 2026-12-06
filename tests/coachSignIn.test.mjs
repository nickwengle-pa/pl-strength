// The coachSignIn Cloud Function, called the same way the sign-in screen
// calls it, running in the Functions emulator, with the real Firestore rules
// deciding what each session may then do.
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase/app";
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signOut,
} from "firebase/auth";
import {
  connectFirestoreEmulator,
  doc,
  getDoc,
  getFirestore,
  setDoc,
} from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import {
  ADMIN_CODE,
  AUTH_URL,
  COACH_CODE,
  FIRESTORE,
  FUNCTIONS,
  PROJECT_ID,
  resetEmulators,
  writeAsOwner,
} from "./helpers.mjs";

/** One browser: its own sign-in state, talking to the emulators. */
const makeBrowser = (name) => {
  const app = initializeApp({ projectId: PROJECT_ID, apiKey: "fake-api-key" }, name);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const functions = getFunctions(app);
  connectAuthEmulator(auth, AUTH_URL, { disableWarnings: true });
  connectFirestoreEmulator(db, FIRESTORE.host, FIRESTORE.port);
  connectFunctionsEmulator(functions, FUNCTIONS.host, FUNCTIONS.port);
  return { app, auth, db, functions };
};

const main = makeBrowser("coach-sign-in-tests");
const other = makeBrowser("someone-else");
const { auth, db } = main;

const coachSignIn = httpsCallable(main.functions, "coachSignIn");
const call = async (firstName, lastName, code) =>
  (await coachSignIn({ firstName, lastName, code })).data;

const rejectsWith = (promise, code) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });

const denied = (promise) => rejectsWith(promise, "permission-denied");

const PROFILE = "athletes/kid/profile/main";

beforeEach(async () => {
  await signOut(auth);
  await signOut(other.auth);
  await resetEmulators();
  await writeAsOwner(PROFILE, { firstName: "Kid", lastName: "One" });
});
after(() => Promise.all([deleteApp(main.app), deleteApp(other.app)]));

describe("coachSignIn", () => {
  test("the coach code signs a new coach in, and that session can do coach things", async () => {
    const result = await call("Pat", "Coach", COACH_CODE);
    assert.deepEqual(result.roles, ["coach"]);
    assert.equal(result.isAdmin, false);

    const cred = await signInWithCustomToken(auth, result.token);
    assert.equal(cred.user.uid, result.uid);
    assert.equal(cred.user.email, "coach-patcoach@pl.strength");

    // The role lives on the session, where no browser can write it.
    const token = await cred.user.getIdTokenResult();
    assert.equal(token.signInProvider, "custom");
    assert.equal(token.claims.coach, true);
    assert.equal(token.claims.admin, false);

    // The claims for this sign-in, which the rules require.
    assert.equal(token.claims.staffSession, 2);
    assert.equal(token.claims.adminSession, false);

    // Still there after the hourly token refresh.
    const refreshed = await cred.user.getIdTokenResult(true);
    assert.equal(refreshed.signInProvider, "custom");
    assert.equal(refreshed.claims.coach, true);
    assert.equal(refreshed.claims.staffSession, 2);

    assert.equal((await getDoc(doc(db, PROFILE))).data().firstName, "Kid");
    await denied(setDoc(doc(db, "config/outline"), { a: 1 }));

    const role = (await getDoc(doc(db, "roles", result.uid))).data();
    assert.deepEqual(role.roles, ["coach"]);
    assert.equal("serverAuth" in role, false);
  });

  test("codes are not case sensitive, like the sign-in screen", async () => {
    const result = await call("Pat", "Coach", ` ${COACH_CODE.toLowerCase()} `);
    assert.deepEqual(result.roles, ["coach"]);
  });

  test("the admin code grants admin and coach in one step", async () => {
    const result = await call("Head", "Coach", ADMIN_CODE);
    assert.deepEqual(result.roles, ["admin", "coach"]);
    assert.equal(result.isAdmin, true);
    const cred = await signInWithCustomToken(auth, result.token);
    assert.equal((await cred.user.getIdTokenResult()).claims.admin, true);
    await setDoc(doc(db, "config/outline"), { a: 1 });
  });

  test("signing in again with the coach code drops admin (existing behaviour)", async () => {
    const first = await call("Head", "Coach", ADMIN_CODE);
    const second = await call("Head", "Coach", COACH_CODE);
    assert.equal(second.uid, first.uid);
    assert.deepEqual(second.roles, ["coach"]);
    const cred = await signInWithCustomToken(auth, second.token);
    assert.equal((await cred.user.getIdTokenResult()).claims.admin, false);
    await denied(setDoc(doc(db, "config/outline"), { a: 1 }));
    const role = (await getDoc(doc(db, "roles", second.uid))).data();
    assert.deepEqual(role.roles, ["coach"]);
  });

  test("a coach's team choices survive signing in again", async () => {
    const first = await call("Pat", "Coach", COACH_CODE);
    await signInWithCustomToken(auth, first.token);
    await setDoc(
      doc(db, "roles", first.uid),
      { teamScopes: ["girls-basketball-varsity"], teamAnchor: "girls-basketball-varsity" },
      { merge: true }
    );
    await signOut(auth);

    const second = await call("Pat", "Coach", COACH_CODE);
    await signInWithCustomToken(auth, second.token);
    const role = (await getDoc(doc(db, "roles", second.uid))).data();
    assert.deepEqual(role.teamScopes, ["girls-basketball-varsity"]);
    assert.equal(role.teamAnchor, "girls-basketball-varsity");
  });

  test("a wrong code is refused and creates nothing", async () => {
    await rejectsWith(call("Pat", "Coach", "NOPE"), "functions/permission-denied");
    await rejectsWith(
      signInWithEmailAndPassword(auth, "coach-patcoach@pl.strength", "NOPEcoach!"),
      "auth/user-not-found"
    );
  });

  test("the old public codes no longer work", async () => {
    await rejectsWith(call("Pat", "Coach", "2468"), "functions/permission-denied");
    await rejectsWith(call("Pat", "Coach", "1357"), "functions/permission-denied");
  });

  test("missing name or code is refused", async () => {
    await rejectsWith(call("", "Coach", COACH_CODE), "functions/invalid-argument");
    await rejectsWith(call("123", "456", COACH_CODE), "functions/invalid-argument");
    await rejectsWith(call("Pat", "Coach", ""), "functions/invalid-argument");
  });
});

describe("accounts and sessions from before the fix", () => {
  const EMAIL = "coach-oldtimer@pl.strength";
  const OLD_PASSWORD = "2468coach!";

  test("an existing coach keeps their account, and the old shared password stops working", async () => {
    // How coach accounts were made before: password derived from the code.
    const legacy = await createUserWithEmailAndPassword(auth, EMAIL, OLD_PASSWORD);
    await signOut(auth);

    const result = await call("Old", "Timer", COACH_CODE);
    assert.equal(result.uid, legacy.user.uid, "same account, so their data is still theirs");

    await rejectsWith(signInWithEmailAndPassword(auth, EMAIL, OLD_PASSWORD), "auth/wrong-password");

    // And the token handed back still signs them in after that password change.
    const cred = await signInWithCustomToken(auth, result.token);
    assert.equal(cred.user.uid, legacy.user.uid);
    assert.equal((await getDoc(doc(db, PROFILE))).data().firstName, "Kid");
  });

  test("a role document forged before the lock gives its author nothing, and does not stop the password being replaced", async () => {
    // Someone signs in to a coach's account with the old public password and,
    // while the old rules still allowed it, writes themselves admin together
    // with the marker an earlier version of this fix trusted.
    const intruder = await createUserWithEmailAndPassword(other.auth, EMAIL, OLD_PASSWORD);
    await writeAsOwner(`roles/${intruder.user.uid}`, {
      roles: ["admin", "coach"],
      serverAuth: true,
      admin: true,
    });
    await denied(getDoc(doc(other.db, PROFILE)));
    await denied(setDoc(doc(other.db, "config/outline"), { a: 1 }));

    // The real coach signs in with the coach code.
    const result = await call("Old", "Timer", COACH_CODE);
    assert.equal(result.uid, intruder.user.uid);
    await signInWithCustomToken(auth, result.token);
    assert.equal((await getDoc(doc(db, PROFILE))).data().firstName, "Kid");
    // The forged "admin" is gone, in the document and in what the rules allow.
    await denied(setDoc(doc(db, "config/outline"), { a: 1 }));
    const role = (await getDoc(doc(db, "roles", result.uid))).data();
    assert.deepEqual(role.roles, ["coach"]);
    assert.equal("serverAuth" in role, false);
    assert.equal("admin" in role, false);

    // The intruder's still-open password session gained nothing from that...
    await denied(getDoc(doc(other.db, PROFILE)));
    await denied(setDoc(doc(other.db, "config/outline"), { a: 1 }));
    // ...and the forged marker did not save their password.
    await signOut(other.auth);
    await rejectsWith(
      signInWithEmailAndPassword(other.auth, EMAIL, OLD_PASSWORD),
      "auth/wrong-password"
    );
  });

  test("an account someone made under a new coach's name is taken back on that coach's first sign-in", async () => {
    await createUserWithEmailAndPassword(other.auth, "coach-newhire@pl.strength", "whatever-i-like");
    const result = await call("New", "Hire", ADMIN_CODE);
    await signInWithCustomToken(auth, result.token);
    await setDoc(doc(db, "config/outline"), { a: 1 });
    // Same account, but the planted session is not an admin and not a coach.
    assert.equal(other.auth.currentUser.uid, result.uid);
    await denied(getDoc(doc(other.db, PROFILE)));
    await denied(setDoc(doc(other.db, "config/outline"), { a: 2 }));
  });
});

describe("one account, several sign-ins", () => {
  test("a coach-code sign-in on the head coach's name does not become admin when the head coach signs in", async () => {
    // Someone who knows only the coach code signs in as the head coach.
    const sneaky = (await httpsCallable(other.functions, "coachSignIn")({
      firstName: "Head",
      lastName: "Coach",
      code: COACH_CODE,
    })).data;
    await signInWithCustomToken(other.auth, sneaky.token);

    // Later the real head coach signs in with the admin code.
    const real = await call("Head", "Coach", ADMIN_CODE);
    assert.equal(real.uid, sneaky.uid);
    await signInWithCustomToken(auth, real.token);
    await setDoc(doc(db, "config/outline"), { a: 1 });

    // The first session picks up the account's new claims on refresh, but it
    // was opened with the coach code, so it is still only a coach.
    const refreshed = await other.auth.currentUser.getIdTokenResult(true);
    assert.equal(refreshed.claims.admin, true);
    assert.equal(refreshed.claims.adminSession, false);
    assert.equal((await getDoc(doc(other.db, PROFILE))).data().firstName, "Kid");
    await denied(setDoc(doc(other.db, "config/outline"), { a: 2 }));
  });

  test("a sign-in token minted anywhere else gives nothing, even on a coach's account", async () => {
    const real = await call("Pat", "Coach", COACH_CODE);
    // A custom token without this function's session claims, as the retired
    // claimCoachRole or an older build would mint. The Auth emulator accepts
    // unsigned tokens, which makes this easy to build here.
    const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const nowSeconds = Math.floor(Date.now() / 1000);
    const foreign = [
      b64({ alg: "none", typ: "JWT" }),
      b64({
        iss: "someone@example.iam.gserviceaccount.com",
        sub: "someone@example.iam.gserviceaccount.com",
        aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
        iat: nowSeconds,
        exp: nowSeconds + 3600,
        uid: real.uid,
      }),
      "",
    ].join(".");
    const cred = await signInWithCustomToken(other.auth, foreign);
    assert.equal(cred.user.uid, real.uid);
    assert.equal((await cred.user.getIdTokenResult()).claims.coach, true);
    await denied(getDoc(doc(other.db, PROFILE)));
  });
});

describe("wrong-code limiting", () => {
  test("too many wrong codes locks sign-in for a while, even with the right code", async () => {
    for (let i = 0; i < 10; i += 1) {
      await rejectsWith(call("Pat", "Coach", `WRONG${i}`), "functions/permission-denied");
    }
    await rejectsWith(call("Pat", "Coach", COACH_CODE), "functions/resource-exhausted");
  });

  test("a burst of guesses sent at the same moment cannot get more than ten looked at", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) => call("Pat", "Coach", `BURST${i}`))
    );
    const codes = results.map((r) => (r.status === "rejected" ? r.reason.code : "accepted"));
    const lookedAt = codes.filter((code) => code === "functions/permission-denied").length;
    assert.ok(lookedAt <= 10, `${lookedAt} guesses were compared with the code`);
    assert.ok(!codes.includes("accepted"));
    await rejectsWith(call("Pat", "Coach", COACH_CODE), "functions/resource-exhausted");
  });

  test("correct sign-ins never count, so a room full of coaches is not locked out", async () => {
    for (let i = 0; i < 9; i += 1) {
      await rejectsWith(call("Pat", "Coach", `WRONG${i}`), "functions/permission-denied");
    }
    for (let i = 0; i < 12; i += 1) {
      const result = await call("Coach", `Number${"abcdefghijkl"[i]}`, COACH_CODE);
      assert.deepEqual(result.roles, ["coach"]);
    }
  });
});
