// Firestore rules: nobody can make themselves a coach or admin from a browser.
//
// Coach / admin comes from the session token only: the session must have been
// opened with a token from the current coachSignIn function (sign_in_provider
// "custom" plus its staffSession claim), the account must carry the role that
// function sets, and admin also needs the admin code on that very sign-in
// (adminSession). Nothing stored in Firestore is trusted for it.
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

const session = (uid, provider, claims = {}) =>
  env
    .authenticatedContext(uid, {
      ...claims,
      firebase: { sign_in_provider: provider, identities: {} },
    })
    .firestore();

/** An athlete, or anyone else who signed in with a name and PIN. */
const as = (uid, claims) => session(uid, "password", claims);
/** A session opened by coachSignIn with the coach code. */
const asCoach = (uid = "coach") =>
  session(uid, "custom", { coach: true, admin: false, staffSession: 2, adminSession: false });
/** A session opened by coachSignIn with the admin code. */
const asAdmin = (uid = "admin") =>
  session(uid, "custom", { coach: true, admin: true, staffSession: 2, adminSession: true });

// What an attacker could have written into their own role document while the
// old rules were live, including the marker an earlier version of this fix
// trusted.
const forgedAdmin = { roles: ["admin", "coach"], serverAuth: true, admin: true, coach: true };

const profile = "athletes/kid/profile/main";

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules, ...FIRESTORE },
  });
});
after(() => env.cleanup());
beforeEach(async () => {
  await env.clearFirestore();
  await seed({
    [profile]: { firstName: "Kid", lastName: "One", accessCode: "1234" },
    "attendance/football-varsity": { athletes: [] },
  });
});

describe("the hole: granting yourself a role", () => {
  test("an athlete cannot create their own coach or admin role document", async () => {
    await assertFails(setDoc(doc(as("athlete"), "roles/athlete"), { roles: ["coach"] }));
    await assertFails(setDoc(doc(as("athlete"), "roles/athlete"), forgedAdmin));
  });

  test("a coach cannot promote themselves to admin", async () => {
    await seed({ "roles/coach": { roles: ["coach"] } });
    await assertFails(
      updateDoc(doc(asCoach(), "roles/coach"), { roles: ["admin", "coach"] })
    );
    await assertFails(updateDoc(doc(asCoach(), "roles/coach"), { admin: true }));
    await assertFails(setDoc(doc(asCoach(), "config/outline"), { a: 1 }));
  });

  test("even an admin's browser cannot write someone else's role", async () => {
    await seed({ "roles/coach": { roles: ["coach"] } });
    await assertFails(setDoc(doc(asAdmin(), "roles/friend"), forgedAdmin));
    await assertFails(
      updateDoc(doc(asAdmin(), "roles/coach"), { roles: ["admin", "coach"] })
    );
  });
});

describe("nothing written in Firestore grants a role", () => {
  test("a role document forged under the old rules, marker and all, grants nothing", async () => {
    await seed({ "roles/sneaky": forgedAdmin });
    await assertFails(getDoc(doc(as("sneaky"), profile)));
    await assertFails(getDoc(doc(as("sneaky"), "attendance/football-varsity")));
    await assertFails(setDoc(doc(as("sneaky"), "config/outline"), { a: 1 }));
    await assertFails(getDoc(doc(as("sneaky"), "roles/someone-else")));
  });

  test("the forged document grants nothing on a server-issued session without the claim either", async () => {
    await seed({ "roles/sneaky": forgedAdmin });
    const db = session("sneaky", "custom");
    await assertFails(getDoc(doc(db, profile)));
    await assertFails(setDoc(doc(db, "config/outline"), { a: 1 }));
  });

  test("a coach whose document was edited to say admin is still only a coach", async () => {
    await seed({ "roles/coach": forgedAdmin });
    await assertSucceeds(getDoc(doc(asCoach(), profile)));
    await assertFails(setDoc(doc(asCoach(), "config/outline"), { a: 1 }));
    await assertFails(deleteDoc(doc(asCoach(), "roles/someone-else")));
  });

  test("legacy `role: admin` string grants nothing", async () => {
    await seed({ "roles/old": { role: "admin" } });
    await assertFails(getDoc(doc(as("old"), profile)));
  });
});

describe("a role only counts on a session the server opened", () => {
  test("a password session on a coach's account is not a coach, even after the account got the claim", async () => {
    // Someone who knew the old public password and kept a session open.
    await seed({ "roles/coach": { roles: ["admin", "coach"] } });
    const stale = as("coach", { coach: true, admin: true });
    await assertFails(getDoc(doc(stale, profile)));
    await assertFails(getDoc(doc(stale, "attendance/football-varsity")));
    await assertFails(setDoc(doc(stale, "config/outline"), { a: 1 }));
  });

  test("a sign-in token from anywhere but the current coachSignIn grants nothing, even on a coach account", async () => {
    // What the retired claimCoachRole function, or an older build of
    // coachSignIn, hands out: a custom token with no session claims, on an
    // account that does carry the role.
    const elsewhere = session("coach", "custom", { coach: true, admin: true });
    await assertFails(getDoc(doc(elsewhere, profile)));
    await assertFails(setDoc(doc(elsewhere, "config/outline"), { a: 1 }));
    const olderVersion = session("coach", "custom", {
      coach: true,
      admin: true,
      staffSession: 1,
      adminSession: true,
    });
    await assertFails(getDoc(doc(olderVersion, profile)));
  });

  test("a coach-code sign-in on an admin's name stays a coach after the admin signs in", async () => {
    // The account now says admin (the real admin just used the admin code),
    // but this session was opened with the coach code.
    const coachCodeSession = session("head", "custom", {
      coach: true,
      admin: true,
      staffSession: 2,
      adminSession: false,
    });
    await assertSucceeds(getDoc(doc(coachCodeSession, profile)));
    await assertFails(setDoc(doc(coachCodeSession, "config/outline"), { a: 1 }));
  });

  test("an admin-code session loses admin once a coach-code sign-in drops it from the account", async () => {
    const downgraded = session("head", "custom", {
      coach: true,
      admin: false,
      staffSession: 2,
      adminSession: true,
    });
    await assertSucceeds(getDoc(doc(downgraded, profile)));
    await assertFails(setDoc(doc(downgraded, "config/outline"), { a: 1 }));
  });

  test("an athlete with no role cannot read another athlete", async () => {
    await assertFails(getDoc(doc(as("other-kid"), profile)));
  });
});

describe("what still has to work", () => {
  beforeEach(() =>
    seed({
      "roles/coach": { roles: ["coach"] },
      "roles/admin": { roles: ["admin", "coach"] },
    })
  );

  test("a server-issued coach reads athletes and writes attendance", async () => {
    await assertSucceeds(getDoc(doc(asCoach(), profile)));
    await assertSucceeds(
      setDoc(doc(asCoach(), "attendance/football-varsity"), { athletes: ["kid"] })
    );
  });

  test("a coach signed in before their role document exists still works", async () => {
    await assertSucceeds(getDoc(doc(asCoach("brand-new"), profile)));
  });

  test("a coach can change their own team selection and history", async () => {
    await assertSucceeds(
      setDoc(
        doc(asCoach(), "roles/coach"),
        { teamScopes: ["football-varsity"], teamAnchor: "football-varsity", accessHistory: {} },
        { merge: true }
      )
    );
  });

  test("a coach cannot fill their role document with an endless team list", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `team-${i}`);
    await assertFails(setDoc(doc(asCoach(), "roles/coach"), { teamScopes: many }, { merge: true }));
  });

  test("a coach can read their own role document and the list of coaches", async () => {
    await assertSucceeds(getDoc(doc(asCoach(), "roles/coach")));
    await assertSucceeds(getDoc(doc(asCoach(), "roles/admin")));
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

  test("an admin can remove a coach's role document; a coach cannot", async () => {
    await assertFails(deleteDoc(doc(asCoach(), "roles/admin")));
    await assertSucceeds(deleteDoc(doc(asAdmin(), "roles/coach")));
  });

  test("only an admin can edit global config", async () => {
    await assertFails(setDoc(doc(asCoach(), "config/outline"), { a: 1 }));
    await assertSucceeds(setDoc(doc(asAdmin(), "config/outline"), { a: 1 }));
  });

  test("nobody can read the wrong-code counters", async () => {
    await assertFails(getDoc(doc(asAdmin(), "coachSignInAttempts/x")));
  });

  test("nobody can read or write serverConfig passcodes from a browser", async () => {
    await assertFails(getDoc(doc(asAdmin(), "serverConfig/passcodes")));
    await assertFails(setDoc(doc(asAdmin(), "serverConfig/passcodes"), { coach: {} }));
    await assertFails(getDoc(doc(asCoach(), "serverConfig/passcodes")));
    await assertFails(getDoc(doc(as("kid"), "serverConfig/passcodes")));
  });

  test("nobody can read or write aiUsage rate-limit counters from a browser", async () => {
    await assertFails(getDoc(doc(asAdmin(), "aiUsage/coach__2026-12-09")));
    await assertFails(setDoc(doc(asAdmin(), "aiUsage/coach__2026-12-09"), { count: 0 }));
    await assertFails(getDoc(doc(asCoach(), "aiUsage/coach__2026-12-09")));
    await assertFails(getDoc(doc(as("kid"), "aiUsage/kid__2026-12-09")));
  });

  test("only coaches and admins can read or write athlete reportNotes", async () => {
    await assertSucceeds(
      setDoc(doc(asCoach(), "athletes/kid/reportNotes/all"), {
        headline: "Great Progress",
        summary: "Steady work.",
      })
    );
    await assertSucceeds(getDoc(doc(asAdmin(), "athletes/kid/reportNotes/all")));
    await assertFails(getDoc(doc(as("kid"), "athletes/kid/reportNotes/all")));
    await assertFails(
      setDoc(doc(as("kid"), "athletes/kid/reportNotes/all"), {
        headline: "Forged",
      })
    );
  });

  test("athletes can read their own aiInsights but only coaches/admins can write them", async () => {
    await assertSucceeds(
      setDoc(doc(asCoach(), "athletes/kid/aiInsights/progression"), {
        overallStatus: "progressing",
      })
    );
    await assertSucceeds(getDoc(doc(as("kid"), "athletes/kid/aiInsights/progression")));
    await assertFails(getDoc(doc(as("other-kid"), "athletes/kid/aiInsights/progression")));
    await assertFails(
      setDoc(doc(as("kid"), "athletes/kid/aiInsights/progression"), {
        overallStatus: "forged",
      })
    );
  });

  test("coaches can update reportSettings only for teams in their scope", async () => {
    await seed({
      "roles/coach": { roles: ["coach"], teamScopes: ["football-varsity"] },
    });
    await assertSucceeds(
      setDoc(doc(asCoach(), "reportSettings/football-varsity"), {
        schoolName: "Purchase Line",
      })
    );
    await assertFails(
      setDoc(doc(asCoach(), "reportSettings/boys-basketball-varsity"), {
        schoolName: "Wrong Team",
      })
    );
    await assertSucceeds(
      setDoc(doc(asAdmin(), "reportSettings/boys-basketball-varsity"), {
        schoolName: "Admin Allowed",
      })
    );
  });
});
