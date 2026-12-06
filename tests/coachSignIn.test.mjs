// The coachSignIn Cloud Function, called the same way the sign-in screen
// calls it, running in the Functions emulator.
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
import { connectFirestoreEmulator, doc, getDoc, getFirestore } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import {
  ADMIN_CODE,
  AUTH_URL,
  COACH_CODE,
  FIRESTORE,
  FUNCTIONS,
  PROJECT_ID,
  resetEmulators,
} from "./helpers.mjs";

const app = initializeApp({ projectId: PROJECT_ID, apiKey: "fake-api-key" }, "coach-sign-in-tests");
const auth = getAuth(app);
const db = getFirestore(app);
const functions = getFunctions(app);
connectAuthEmulator(auth, AUTH_URL, { disableWarnings: true });
connectFirestoreEmulator(db, FIRESTORE.host, FIRESTORE.port);
connectFunctionsEmulator(functions, FUNCTIONS.host, FUNCTIONS.port);

const coachSignIn = httpsCallable(functions, "coachSignIn");
const call = async (firstName, lastName, code) =>
  (await coachSignIn({ firstName, lastName, code })).data;

const rejectsWith = (promise, code) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });

beforeEach(async () => {
  await signOut(auth);
  await resetEmulators();
});
after(() => deleteApp(app));

describe("coachSignIn", () => {
  test("the coach code signs a new coach in with the coach role", async () => {
    const result = await call("Pat", "Coach", COACH_CODE);
    assert.deepEqual(result.roles, ["coach"]);
    assert.equal(result.isAdmin, false);

    const cred = await signInWithCustomToken(auth, result.token);
    assert.equal(cred.user.uid, result.uid);
    assert.equal(cred.user.email, "coach-patcoach@pl.strength");

    const role = (await getDoc(doc(db, "roles", result.uid))).data();
    assert.deepEqual(role.roles, ["coach"]);
    assert.equal(role.serverAuth, true);
  });

  test("codes are not case sensitive, like the sign-in screen", async () => {
    const result = await call("Pat", "Coach", ` ${COACH_CODE.toLowerCase()} `);
    assert.deepEqual(result.roles, ["coach"]);
  });

  test("the admin code grants admin and coach in one step", async () => {
    const result = await call("Head", "Coach", ADMIN_CODE);
    assert.deepEqual(result.roles, ["admin", "coach"]);
    assert.equal(result.isAdmin, true);
  });

  test("signing in again with the coach code drops admin (existing behaviour)", async () => {
    const first = await call("Head", "Coach", ADMIN_CODE);
    const second = await call("Head", "Coach", COACH_CODE);
    assert.equal(second.uid, first.uid);
    assert.deepEqual(second.roles, ["coach"]);
    await signInWithCustomToken(auth, second.token);
    const role = (await getDoc(doc(db, "roles", second.uid))).data();
    assert.deepEqual(role.roles, ["coach"]);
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

  test("an existing coach keeps their account, and the old shared password stops working", async () => {
    // How coach accounts were made before: password derived from the code.
    const legacy = await createUserWithEmailAndPassword(
      auth,
      "coach-oldtimer@pl.strength",
      "2468coach!"
    );
    await signOut(auth);

    const result = await call("Old", "Timer", COACH_CODE);
    assert.equal(result.uid, legacy.user.uid, "same account, so their data is still theirs");

    await rejectsWith(
      signInWithEmailAndPassword(auth, "coach-oldtimer@pl.strength", "2468coach!"),
      "auth/wrong-password"
    );

    // And the token handed back still signs them in after that password change.
    const cred = await signInWithCustomToken(auth, result.token);
    assert.equal(cred.user.uid, legacy.user.uid);
  });

  test("too many wrong codes locks sign-in for a while, even with the right code", async () => {
    for (let i = 0; i < 10; i += 1) {
      await rejectsWith(call("Pat", "Coach", `WRONG${i}`), "functions/permission-denied");
    }
    await rejectsWith(call("Pat", "Coach", COACH_CODE), "functions/resource-exhausted");
  });
});
