// Firestore rules: nobody can make themselves a coach or admin from a browser.
import { after, before, beforeEach, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { FIRESTORE, PROJECT_ID } from "./helpers.mjs";

const rules = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../firestore.rules"),
  "utf8"
);

let env;

/** Write documents as the server would (rules bypassed). */
const seed = (docs) =>
  env.withSecurityRulesDisabled(async (ctx) => {
    for (const [path, data] of Object.entries(docs)) {
      await setDoc(doc(ctx.firestore(), path), data);
    }
  });

const as = (uid) => env.authenticatedContext(uid).firestore();

const serverCoach = { roles: ["coach"], serverAuth: true };
const serverAdmin = { roles: ["admin", "coach"], serverAuth: true };

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules, ...FIRESTORE },
  });
});
after(() => env.cleanup());
beforeEach(() => env.clearFirestore());

describe("the hole: granting yourself a role", () => {
  test("an athlete cannot create their own coach role", async () => {
    await assertFails(setDoc(doc(as("athlete"), "roles/athlete"), { roles: ["coach"] }));
  });

  test("an athlete cannot create their own admin role", async () => {
    await assertFails(
      setDoc(doc(as("athlete"), "roles/athlete"), { roles: ["admin", "coach"] })
    );
  });

  test("an athlete cannot forge the server stamp", async () => {
    await assertFails(
      setDoc(doc(as("athlete"), "roles/athlete"), { roles: ["coach"], serverAuth: true })
    );
  });

  test("a coach cannot promote themselves to admin", async () => {
    await seed({ "roles/coach": serverCoach });
    await assertFails(
      updateDoc(doc(as("coach"), "roles/coach"), { roles: ["admin", "coach"] })
    );
  });

  test("a self-made role document cannot be upgraded with the server stamp", async () => {
    await seed({ "roles/sneaky": { roles: ["admin", "coach"] } });
    await assertFails(updateDoc(doc(as("sneaky"), "roles/sneaky"), { serverAuth: true }));
  });

  test("even an admin's browser cannot write someone else's role", async () => {
    await seed({ "roles/admin": serverAdmin, "roles/coach": serverCoach });
    await assertFails(setDoc(doc(as("admin"), "roles/friend"), serverAdmin));
    await assertFails(
      updateDoc(doc(as("admin"), "roles/coach"), { roles: ["admin", "coach"] })
    );
  });
});

describe("role documents made under the old rules grant nothing", () => {
  const profile = "athletes/kid/profile/main";

  beforeEach(() =>
    seed({
      [profile]: { firstName: "Kid", lastName: "One", accessCode: "1234" },
      "attendance/football-varsity": { athletes: [] },
    })
  );

  test("self-made admin (no server stamp) cannot read athletes or attendance", async () => {
    await seed({ "roles/sneaky": { roles: ["admin", "coach"] } });
    await assertFails(getDoc(doc(as("sneaky"), profile)));
    await assertFails(getDoc(doc(as("sneaky"), "attendance/football-varsity")));
  });

  test("legacy `role: admin` string grants nothing", async () => {
    await seed({ "roles/old": { role: "admin" } });
    await assertFails(getDoc(doc(as("old"), profile)));
  });

  test("an athlete with no role cannot read another athlete", async () => {
    await assertFails(getDoc(doc(as("other-kid"), profile)));
  });
});

describe("what still has to work", () => {
  const profile = "athletes/kid/profile/main";

  beforeEach(() =>
    seed({
      "roles/coach": serverCoach,
      "roles/admin": serverAdmin,
      [profile]: { firstName: "Kid", lastName: "One" },
      "attendance/football-varsity": { athletes: [] },
    })
  );

  test("a server-issued coach reads athletes and writes attendance", async () => {
    await assertSucceeds(getDoc(doc(as("coach"), profile)));
    await assertSucceeds(
      setDoc(doc(as("coach"), "attendance/football-varsity"), { athletes: ["kid"] })
    );
  });

  test("a coach can change their own team selection and history", async () => {
    await assertSucceeds(
      setDoc(
        doc(as("coach"), "roles/coach"),
        { teamScopes: ["football-varsity"], teamAnchor: "football-varsity", accessHistory: {} },
        { merge: true }
      )
    );
  });

  test("a coach can read their own role document", async () => {
    await assertSucceeds(getDoc(doc(as("coach"), "roles/coach")));
  });

  test("an athlete reads and updates their own profile and logs a session", async () => {
    await assertSucceeds(getDoc(doc(as("kid"), profile)));
    await assertSucceeds(updateDoc(doc(as("kid"), profile), { weight: 180 }));
    await assertSucceeds(
      setDoc(doc(as("kid"), "athletes/kid/sessions/s1"), { lift: "squat" })
    );
  });

  test("an athlete can read (but not write) their own missing role document", async () => {
    await assertSucceeds(getDoc(doc(as("kid"), "roles/kid")));
    await assertFails(setDoc(doc(as("kid"), "roles/kid"), { teamScopes: [] }));
  });

  test("an admin can remove a coach's role; a coach cannot", async () => {
    await assertFails(deleteDoc(doc(as("coach"), "roles/admin")));
    await assertSucceeds(deleteDoc(doc(as("admin"), "roles/coach")));
  });

  test("only an admin can edit global config", async () => {
    await assertFails(setDoc(doc(as("coach"), "config/outline"), { a: 1 }));
    await assertSucceeds(setDoc(doc(as("admin"), "config/outline"), { a: 1 }));
  });

  test("nobody can read the wrong-code counters", async () => {
    await assertFails(getDoc(doc(as("admin"), "coachSignInAttempts/x")));
  });
});
