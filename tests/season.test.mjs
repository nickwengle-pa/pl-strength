// Start New Season: the database rules that protect a season's attendance
// sheet, and the engine (src/lib/season.ts) run for real against the
// emulator with those rules switched on.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";
import { FIRESTORE, PROJECT_ID } from "./helpers.mjs";
import { loadSeasonEngine } from "./buildSeason.mjs";

const rules = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../firestore.rules"),
  "utf8"
);

let env;
let season;

const seed = (docs) =>
  env.withSecurityRulesDisabled(async (ctx) => {
    for (const [path, data] of Object.entries(docs)) {
      await setDoc(doc(ctx.firestore(), path), data);
    }
  });

// withSecurityRulesDisabled does not pass the callback's result back.
const unruled = async (fn) => {
  let out;
  await env.withSecurityRulesDisabled(async (ctx) => {
    out = await fn(ctx.firestore());
  });
  return out;
};

/** Read a document as the server would (rules bypassed). */
const peek = (path) =>
  unruled(async (db) => {
    const snap = await getDoc(doc(db, path));
    return snap.exists() ? snap.data() : null;
  });

const peekAll = (path) =>
  unruled(async (db) => {
    const snap = await getDocs(collection(db, path));
    return Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
  });

const session = (uid, provider, claims = {}) =>
  env
    .authenticatedContext(uid, {
      ...claims,
      firebase: { sign_in_provider: provider, identities: {} },
    })
    .firestore();
const asAthlete = (uid) => session(uid, "password");
const asCoach = (uid = "coach") =>
  session(uid, "custom", { coach: true, admin: false, staffSession: 2, adminSession: false });
const asAdmin = (uid = "admin") =>
  session(uid, "custom", { coach: true, admin: true, staffSession: 2, adminSession: true });

const VARSITY = "football-varsity";
const JH = "football-junior-high";
const sheetPath = (team) => `attendance/${team}`;

// What the app's save sends since seasons exist: the season id the tab loaded
// and a server stamp, merged into the sheet.
const newBuildSave = (db, team, seasonId, data) =>
  setDoc(
    doc(db, sheetPath(team)),
    { ...data, seasonId, seasonWriteAt: serverTimestamp(), updatedAt: serverTimestamp() },
    { merge: true }
  );
// What a build from before seasons sends: no season fields at all.
const oldBuildSave = (db, team, data) =>
  setDoc(doc(db, sheetPath(team)), { ...data, updatedAt: serverTimestamp() }, { merge: true });

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules, ...FIRESTORE },
  });
  season = await loadSeasonEngine();
});
after(() => env.cleanup());
beforeEach(() => env.clearFirestore());

// ---------------------------------------------------------------------------

describe("rules: a team that never started a season works as before", () => {
  beforeEach(() => seed({ [sheetPath(VARSITY)]: { athletes: [], dates: [] } }));

  test("old and new builds can both save", async () => {
    await assertSucceeds(oldBuildSave(asCoach(), VARSITY, { dates: ["2026-02-10"] }));
    await assertSucceeds(newBuildSave(asCoach(), VARSITY, null, { dates: ["2026-02-11"] }));
    await assertSucceeds(setDoc(doc(asCoach(), sheetPath(VARSITY)), { athletes: ["x"] }));
  });

  test("a coach can create a sheet for a team that has none", async () => {
    await assertSucceeds(oldBuildSave(asCoach(), JH, { dates: [] }));
  });

  test("nobody but an admin starting a season can put a season on a sheet", async () => {
    const stamp = { seasonSetAt: serverTimestamp(), seasonWriteAt: serverTimestamp() };
    await assertFails(newBuildSave(asCoach(), VARSITY, "s1", stamp));
    await assertFails(setDoc(doc(asCoach(), sheetPath(JH)), { seasonId: "s1", ...stamp }));
    // An admin too, unless the write is stamped as a season change.
    await assertFails(newBuildSave(asAdmin(), VARSITY, "s1", {}));
    await assertSucceeds(newBuildSave(asAdmin(), VARSITY, "s1", stamp));
    await assertSucceeds(setDoc(doc(asAdmin(), sheetPath(JH)), { seasonId: "s1", ...stamp }));
  });

  test("athletes still cannot read or write a sheet", async () => {
    await assertFails(getDoc(doc(asAthlete("kid"), sheetPath(VARSITY))));
    await assertFails(oldBuildSave(asAthlete("kid"), VARSITY, { dates: [] }));
  });
});

describe("rules: a sheet in a season refuses copies from before it", () => {
  beforeEach(() =>
    seed({
      [sheetPath(VARSITY)]: {
        athletes: [],
        dates: [],
        seasonId: "s2",
        seasonWriteAt: new Date("2026-12-01T00:00:00Z"),
        seasonSetAt: new Date("2026-12-01T00:00:00Z"),
      },
    })
  );

  test("a build from before seasons cannot save (coach or admin)", async () => {
    await assertFails(oldBuildSave(asCoach(), VARSITY, { dates: ["2026-05-21"] }));
    await assertFails(oldBuildSave(asAdmin(), VARSITY, { dates: ["2026-05-21"] }));
    // Its full-overwrite form would wipe the season id: refused as well.
    await assertFails(setDoc(doc(asCoach(), sheetPath(VARSITY)), { dates: ["2026-05-21"] }));
  });

  test("a tab that loaded the sheet in this season saves normally", async () => {
    await assertSucceeds(newBuildSave(asCoach(), VARSITY, "s2", { dates: ["2026-12-07"] }));
    await assertSucceeds(
      updateDoc(doc(asCoach(), sheetPath(VARSITY)), {
        dates: ["2026-12-08"],
        seasonWriteAt: serverTimestamp(),
      })
    );
  });

  test("a tab still holding last season's copy is refused", async () => {
    await assertFails(newBuildSave(asCoach(), VARSITY, "s1", { dates: ["2026-05-21"] }));
    await assertFails(newBuildSave(asCoach(), VARSITY, null, { dates: ["2026-05-21"] }));
    await assertFails(newBuildSave(asAdmin(), VARSITY, null, { dates: ["2026-05-21"] }));
  });

  test("a stamp the browser made up is not accepted", async () => {
    await assertFails(
      setDoc(
        doc(asCoach(), sheetPath(VARSITY)),
        { dates: ["2026-05-21"], seasonWriteAt: new Date() },
        { merge: true }
      )
    );
  });

  test("only an admin can move the sheet to another season, and never to none or blank", async () => {
    const stamp = { seasonSetAt: serverTimestamp() };
    await assertFails(newBuildSave(asCoach(), VARSITY, "s3", stamp));
    await assertFails(newBuildSave(asAdmin(), VARSITY, "s3", {}));
    await assertFails(newBuildSave(asAdmin(), VARSITY, null, stamp));
    await assertFails(newBuildSave(asAdmin(), VARSITY, "", stamp));
    await assertSucceeds(newBuildSave(asAdmin(), VARSITY, "s3", stamp));
  });

  test("a coach cannot delete the sheet to get around it", async () => {
    await assertFails(deleteDoc(doc(asCoach(), sheetPath(VARSITY))));
  });
});

describe("rules: season archives and run records", () => {
  const archive = { team: VARSITY, sheet: { dates: [] }, archivedAt: serverTimestamp() };

  test("only an admin can write an archive, once, and nobody can change it", async () => {
    await assertFails(setDoc(doc(asCoach(), "seasonArchives/a1"), archive));
    await assertFails(
      setDoc(doc(asAdmin(), "seasonArchives/a1"), { ...archive, archivedAt: new Date(0) })
    );
    await assertFails(setDoc(doc(asAdmin(), "seasonArchives/a1"), { team: VARSITY }));
    await assertSucceeds(setDoc(doc(asAdmin(), "seasonArchives/a1"), archive));
    await assertFails(setDoc(doc(asAdmin(), "seasonArchives/a1"), archive));
    await assertFails(updateDoc(doc(asAdmin(), "seasonArchives/a1"), { sheet: {} }));
    await assertFails(deleteDoc(doc(asAdmin(), "seasonArchives/a1")));
  });

  test("coaches can open an archive; athletes cannot", async () => {
    await seed({ "seasonArchives/a1": { team: VARSITY, sheet: {} } });
    await assertSucceeds(getDoc(doc(asCoach(), "seasonArchives/a1")));
    await assertFails(getDoc(doc(asAthlete("kid"), "seasonArchives/a1")));
  });

  test("run records are for admins only and cannot be deleted", async () => {
    await assertFails(setDoc(doc(asCoach(), "seasonRollovers/r1"), { status: "running" }));
    await assertSucceeds(setDoc(doc(asAdmin(), "seasonRollovers/r1"), { status: "running" }));
    await assertSucceeds(updateDoc(doc(asAdmin(), "seasonRollovers/r1"), { status: "done" }));
    await assertFails(getDoc(doc(asCoach(), "seasonRollovers/r1")));
    await assertFails(deleteDoc(doc(asAdmin(), "seasonRollovers/r1")));
  });

  test("everyone signed in can read the season list; only an admin can change it", async () => {
    await seed({ "config/seasons": { teams: {} } });
    await assertSucceeds(getDoc(doc(asAthlete("kid"), "config/seasons")));
    await assertFails(setDoc(doc(asCoach(), "config/seasons"), { teams: {} }));
    await assertFails(setDoc(doc(asAthlete("kid"), "config/seasons"), { teams: {} }));
  });

  test("athletes cannot set or clear inactiveTeams on their own profile, but coaches can", async () => {
    await assertFails(
      setDoc(doc(asAthlete("kid"), "athletes/kid/profile/main"), {
        firstName: "Kid",
        inactiveTeams: { [VARSITY]: { reason: "movedUp", to: JH } },
      })
    );
    await seed({
      "athletes/kid/profile/main": {
        firstName: "Kid",
        lastName: "One",
        team: VARSITY,
        inactiveTeams: { [VARSITY]: { reason: "graduated" } },
      },
    });
    // Athlete can still save their own normal profile fields.
    await assertSucceeds(
      updateDoc(doc(asAthlete("kid"), "athletes/kid/profile/main"), { weight: 185 })
    );
    // Athlete cannot remove or alter inactiveTeams to un-hide or move themselves.
    await assertFails(
      updateDoc(doc(asAthlete("kid"), "athletes/kid/profile/main"), { inactiveTeams: {} })
    );
    // Coaches and admins can update inactiveTeams.
    await assertSucceeds(
      updateDoc(doc(asCoach(), "athletes/kid/profile/main"), { inactiveTeams: {} })
    );
  });
});

// ---------------------------------------------------------------------------

describe("season helpers", () => {
  test("suggested names and start dates", () => {
    assert.equal(season.suggestSeasonLabel("football", "2026-12-06"), "2027");
    assert.equal(season.suggestSeasonLabel("football", "2027-06-01"), "2027");
    assert.equal(season.suggestClosingLabel("football", "2026-12-06"), "2026");
    assert.equal(season.suggestSeasonLabel("basketball", "2026-12-06"), "2026-27");
    assert.equal(season.suggestSeasonLabel("basketball", "2027-02-01"), "2026-27");
    assert.equal(season.suggestClosingLabel("basketball", "2026-12-06"), "2025-26");
    // Football is between seasons in December: start today.
    assert.equal(season.suggestStartDate("football", "2026-12-06"), "2026-12-06");
    // Basketball is being played: the season began November 1.
    assert.equal(season.suggestStartDate("basketball", "2026-12-06"), "2026-11-01");
    assert.equal(season.suggestStartDate("basketball", "2027-02-10"), "2026-11-01");
    assert.equal(season.suggestStartDate("football", "2027-09-15"), "2027-08-01");
  });

  test("grades 6 to 11 go up one; everything else is left alone", () => {
    assert.equal(season.bumpGrade("9"), "10");
    assert.equal(season.bumpGrade(" 11 "), "12");
    assert.equal(season.bumpGrade(8), "9");
    assert.equal(season.bumpGrade("12"), "12");
    assert.equal(season.bumpGrade(""), "");
    assert.equal(season.bumpGrade("Fr"), "Fr");
    assert.equal(season.bumpGrade(undefined), undefined);
  });
});

// ---------------------------------------------------------------------------

const row = (id, firstName, lastName, grade, extra = {}) => ({
  id,
  firstName,
  lastName,
  level: VARSITY,
  ...(grade ? { grade } : {}),
  ...extra,
});

// Last season's varsity sheet: a senior, two returning, one who quit, and a
// row with no account behind it.
const lastSeasonSheet = () => ({
  dates: ["2026-02-10", "2026-05-21"],
  athletes: [
    row("r-senior", "Sam", "Senior", "12", { uid: "senior" }),
    row("r-junior", "Jo", "Junior", "11", { uid: "junior" }),
    row("r-soph", "Sky", "Soph", "10", { uid: "soph" }),
    row("r-quit", "Quin", "Quit", "10", { uid: "quit" }),
    row("r-paper", "Pat", "Paper", ""),
  ],
  records: {
    "r-senior": { "2026-02-10": true, "2026-05-21": true },
    "r-junior": { "2026-02-10": true, "2026-05-21": false },
    "r-soph": { "2026-05-21": true },
  },
  sessionSelections: { "r-junior": { "2026-02-10": "session-1" } },
  sessionsByDate: { "2026-02-10": [{ key: "session-1", label: "After School" }] },
  sessionLocks: { "2026-02-10": { "session-1": true } },
  lockedDates: { "2026-02-10": true },
  reviewedDuplicatePairKeys: ["a|b"],
  updatedAt: new Date("2026-05-21T20:00:00Z"),
});

const profileDoc = (firstName, lastName, team, extra = {}) => ({
  firstName,
  lastName,
  team,
  teamAnchor: team,
  teamScopes: [team],
  tm: { bench: 185, squat: 275, deadlift: 315, press: 115 },
  currentWeek: 3,
  currentCycle: 2,
  teamData: { [team]: { tm: { bench: 185 }, currentWeek: 3, currentCycle: 2 } },
  ...extra,
});

const seedVarsity = () =>
  seed({
    [sheetPath(VARSITY)]: lastSeasonSheet(),
    [`attendanceStatus/${VARSITY}`]: { dates: ["2026-02-10", "2026-05-21"] },
    "athletes/senior/profile/main": profileDoc("Sam", "Senior", VARSITY),
    "athletes/junior/profile/main": profileDoc("Jo", "Junior", VARSITY),
    "athletes/soph/profile/main": profileDoc("Sky", "Soph", VARSITY),
    "athletes/quit/profile/main": profileDoc("Quin", "Quit", VARSITY),
    "athletes/senior/sessions/s1": { lift: "bench", team: VARSITY, est1rm: 225 },
  });

const NOW = Date.UTC(2026, 11, 6, 15, 0, 0);
const planFor = (team, overrides = {}) => {
  const nowMs = overrides.nowMs ?? NOW;
  return {
    team,
    rolloverId: season.newRolloverId(team, nowMs),
    label: "2027",
    startDate: "2026-12-06",
    startMs: season.localMidnightMs("2026-12-06"),
    closingLabel: "2026",
    today: "2026-12-06",
    nowMs,
    startedBy: "admin",
    bumpGrades: true,
    moveUpTarget: null,
    leaving: [],
    ...overrides,
  };
};

const varsityPlan = (overrides = {}) =>
  planFor(VARSITY, {
    leaving: [
      { uid: "senior", rowIds: ["r-senior"], name: "Sam Senior", choice: "graduated" },
      { uid: "quit", rowIds: ["r-quit"], name: "Quin Quit", choice: "left" },
    ],
    ...overrides,
  });

describe("starting a season", () => {
  beforeEach(seedVarsity);

  test("archives the old sheet, starts a clean one, hides who left, touches nothing else", async () => {
    const before = await peek(sheetPath(VARSITY));
    const plan = varsityPlan();
    const journal = await season.startSeason(asAdmin(), plan);
    assert.equal(journal.status, "done");
    assert.deepEqual(journal.counts, {
      rowsBefore: 5,
      rowsKept: 3,
      datesArchived: 2,
      datesCarried: 0,
      marksArchived: 4,
      graduated: 1,
      left: 1,
      movedUp: 0,
    });

    // The archive is the old sheet, untouched.
    const archive = await peek(`seasonArchives/${plan.rolloverId}`);
    assert.deepEqual(archive.sheet, before);
    assert.equal(archive.label, "2026");
    assert.equal(archive.startDate, "2026-02-10");
    assert.equal(archive.endDate, "2026-05-21");

    // The new sheet: the three who stay, a grade older, no days, no marks.
    const sheet = await peek(sheetPath(VARSITY));
    assert.deepEqual(
      sheet.athletes.map((a) => [a.id, a.grade ?? ""]),
      [
        ["r-junior", "12"],
        ["r-soph", "11"],
        ["r-paper", ""],
      ]
    );
    assert.deepEqual(sheet.dates, []);
    assert.deepEqual(sheet.records, {});
    assert.deepEqual(sheet.lockedDates, {});
    assert.equal(sheet.seasonId, plan.rolloverId);
    assert.equal(sheet.seasonLabel, "2027");

    const status = await peek(`attendanceStatus/${VARSITY}`);
    assert.deepEqual(status.dates, []);
    assert.equal(status.seasonId, plan.rolloverId);

    const config = await peek("config/seasons");
    const entry = config.teams[VARSITY];
    assert.equal(entry.label, "2027");
    assert.equal(entry.startDate, "2026-12-06");
    assert.equal(entry.activeRollover, undefined);
    assert.deepEqual(entry.previous, [
      {
        seasonId: null,
        label: "2026",
        startDate: "2026-02-10",
        endDate: "2026-05-21",
        archiveId: plan.rolloverId,
      },
    ]);

    // Hidden on this team only, and nothing else on the profile changed.
    const senior = await peek("athletes/senior/profile/main");
    assert.equal(senior.inactiveTeams[VARSITY].reason, "graduated");
    assert.equal(senior.inactiveTeams[VARSITY].rolloverId, plan.rolloverId);
    const { inactiveTeams, ...seniorRest } = senior;
    assert.deepEqual(seniorRest, profileDoc("Sam", "Senior", VARSITY));
    assert.equal((await peek("athletes/quit/profile/main")).inactiveTeams[VARSITY].reason, "left");

    // Returning athletes are not written at all: maxes, week and cycle stay.
    assert.deepEqual(await peek("athletes/junior/profile/main"), profileDoc("Jo", "Junior", VARSITY));
    // Lifts are never touched for someone who graduates.
    assert.deepEqual(await peek("athletes/senior/sessions/s1"), {
      lift: "bench",
      team: VARSITY,
      est1rm: 225,
    });
  });

  test("after it, old copies of the sheet cannot be saved and fresh ones can", async () => {
    const plan = varsityPlan();
    await season.startSeason(asAdmin(), plan);
    // A coach's phone that still has last season's sheet open.
    await assertFails(oldBuildSave(asCoach(), VARSITY, lastSeasonSheet()));
    await assertFails(newBuildSave(asCoach(), VARSITY, null, lastSeasonSheet()));
    await assertSucceeds(
      newBuildSave(asCoach(), VARSITY, plan.rolloverId, { dates: ["2026-12-07"] })
    );
    const sheet = await peek(sheetPath(VARSITY));
    assert.deepEqual(sheet.dates, ["2026-12-07"]);
  });

  test("a coach cannot start one, and nothing changes when they try", async () => {
    const before = await peek(sheetPath(VARSITY));
    await assert.rejects(season.startSeason(asCoach(), varsityPlan()), {
      code: "season/not-allowed",
    });
    assert.deepEqual(await peek(sheetPath(VARSITY)), before);
    assert.equal(await peek("config/seasons"), null);
    assert.deepEqual(await peekAll("seasonArchives"), {});
  });

  test("a team that is mid-season keeps the days since its season began", async () => {
    const team = "girls-basketball-varsity";
    await seed({
      [sheetPath(team)]: {
        dates: ["2026-03-02", "2026-11-10", "2026-12-01"],
        athletes: [row("g1", "Gia", "Guard", "11", { level: team })],
        records: { g1: { "2026-03-02": true, "2026-11-10": true, "2026-12-01": false } },
        sessionsByDate: {
          "2026-03-02": [{ key: "session-1", label: "After School" }],
          "2026-11-10": [{ key: "session-1", label: "After School" }],
        },
        lockedDates: { "2026-03-02": true, "2026-11-10": true },
      },
    });
    const plan = planFor(team, {
      label: "2026-27",
      closingLabel: "2025-26",
      startDate: "2026-11-01",
      startMs: season.localMidnightMs("2026-11-01"),
      bumpGrades: false,
    });
    await season.startSeason(asAdmin(), plan);
    const sheet = await peek(sheetPath(team));
    assert.deepEqual(sheet.dates, ["2026-11-10", "2026-12-01"]);
    assert.deepEqual(sheet.records, { g1: { "2026-11-10": true, "2026-12-01": false } });
    assert.deepEqual(Object.keys(sheet.sessionsByDate), ["2026-11-10"]);
    assert.deepEqual(sheet.lockedDates, { "2026-11-10": true });
    assert.equal(sheet.athletes[0].grade, "11");
    const archive = await peek(`seasonArchives/${plan.rolloverId}`);
    assert.equal(archive.sheet.dates.length, 3);
    assert.equal(archive.endDate, "2026-03-02");
  });

  test("a team with no sheet at all can still be started", async () => {
    const team = "boys-basketball-varsity";
    const plan = planFor(team, { label: "2026-27", startDate: "2026-11-01" });
    const journal = await season.startSeason(asAdmin(), plan);
    assert.equal(journal.status, "done");
    assert.equal((await peek(sheetPath(team))).seasonId, plan.rolloverId);
    assert.equal(await peek(`seasonArchives/${plan.rolloverId}`), null);
    assert.deepEqual((await peek("config/seasons")).teams[team].previous, []);
  });

  test("a second season cannot start on or before the current one's first day", async () => {
    await season.startSeason(asAdmin(), varsityPlan());
    const again = varsityPlan({ nowMs: NOW + 60000, label: "2028" });
    await assert.rejects(season.startSeason(asAdmin(), again), {
      code: "season/start-not-after-current",
    });
    assert.equal((await peek(`seasonRollovers/${again.rolloverId}`)).status, "failed");
    assert.equal((await peek("config/seasons")).teams[VARSITY].label, "2027");

    // Next year it can, and the 2027 season joins the list of past ones.
    const next = varsityPlan({
      nowMs: NOW + 120000,
      label: "2028",
      startDate: "2027-12-05",
      today: "2027-12-05",
      leaving: [],
    });
    await season.startSeason(asAdmin(), next);
    const entry = (await peek("config/seasons")).teams[VARSITY];
    assert.deepEqual(
      entry.previous.map((p) => p.label),
      ["2026", "2027"]
    );
    assert.equal(entry.previous[1].archiveId, next.rolloverId);
  });

  test("an athlete whose account was deleted in the meantime does not stop it", async () => {
    const plan = varsityPlan({
      leaving: [{ uid: "ghost", rowIds: [], name: "Gone Ghost", choice: "graduated" }],
    });
    const journal = await season.startSeason(asAdmin(), plan);
    assert.equal(journal.status, "done");
    assert.deepEqual(journal.missingProfiles, ["ghost"]);
    assert.equal(await peek("athletes/ghost/profile/main"), null);
  });
});

describe("an interrupted start can be resumed", () => {
  beforeEach(seedVarsity);

  for (const step of ["sheet", "profiles", "finish"]) {
    test(`connection lost at "${step}"`, async () => {
      const plan = varsityPlan();
      await assert.rejects(
        season.startSeason(asAdmin(), plan, (progress) => {
          if (progress.step === step) throw new Error("connection lost");
        }),
        /connection lost/
      );
      const entry = (await peek("config/seasons"))?.teams?.[VARSITY];
      if (step === "sheet") {
        assert.equal(entry, undefined);
      } else {
        // The screen finds the unfinished run through this marker.
        assert.equal(entry.activeRollover, plan.rolloverId);
      }

      const journal = await season.resumeSeason(asAdmin(), plan.rolloverId);
      assert.equal(journal.status, "done");
      const sheet = await peek(sheetPath(VARSITY));
      assert.deepEqual(
        sheet.athletes.map((a) => a.id),
        ["r-junior", "r-soph", "r-paper"]
      );
      // Grades were bumped once, not twice.
      assert.equal(sheet.athletes[0].grade, "12");
      const archive = await peek(`seasonArchives/${plan.rolloverId}`);
      assert.equal(archive.sheet.athletes.length, 5);
      assert.equal((await peek("config/seasons")).teams[VARSITY].activeRollover, undefined);
      assert.equal(
        (await peek("athletes/senior/profile/main")).inactiveTeams[VARSITY].reason,
        "graduated"
      );
      // Resuming again changes nothing.
      assert.equal((await season.resumeSeason(asAdmin(), plan.rolloverId)).status, "done");
    });
  }

  test("a second start is refused while one is unfinished", async () => {
    const plan = varsityPlan();
    await assert.rejects(
      season.startSeason(asAdmin(), plan, (progress) => {
        if (progress.step === "profiles") throw new Error("connection lost");
      })
    );
    const other = varsityPlan({ nowMs: NOW + 5000, startDate: "2026-12-06" });
    await assert.rejects(season.startSeason(asAdmin(), other), {
      code: "season/another-running",
    });
  });
});

describe("moving junior-high athletes up", () => {
  const jhSheet = () => ({
    dates: ["2026-03-01"],
    athletes: [
      row("j-eight", "Eli", "Eighth", "8", { uid: "eight", level: JH }),
      row("j-seven", "Sal", "Seventh", "7", { uid: "seven", level: JH }),
    ],
    records: { "j-eight": { "2026-03-01": true }, "j-seven": { "2026-03-01": true } },
  });
  const jhPlan = (overrides = {}) =>
    planFor(JH, {
      nowMs: NOW + 60000,
      moveUpTarget: VARSITY,
      leaving: [{ uid: "eight", rowIds: ["j-eight"], name: "Eli Eighth", choice: "moveUp" }],
      ...overrides,
    });

  beforeEach(async () => {
    await seedVarsity();
    await seed({
      [sheetPath(JH)]: jhSheet(),
      "athletes/eight/profile/main": profileDoc("Eli", "Eighth", JH),
      "athletes/seven/profile/main": profileDoc("Sal", "Seventh", JH),
      "athletes/eight/sessions/a": { lift: "squat", team: JH, est1rm: 200 },
      "athletes/eight/sessions/b": { lift: "bench", team: JH, est1rm: 120 },
      "athletes/eight/sessions/c": { lift: "bench", est1rm: 100 },
    });
  });

  test("varsity has to be started first", async () => {
    const before = await peek(sheetPath(JH));
    await assert.rejects(season.startSeason(asAdmin(), jhPlan()), {
      code: "season/start-target-first",
    });
    assert.deepEqual(await peek(sheetPath(JH)), before);
    assert.equal((await peek("athletes/eight/profile/main")).inactiveTeams, undefined);
  });

  test("their row, lifts and membership follow them", async () => {
    await season.startSeason(asAdmin(), varsityPlan());
    const plan = jhPlan();
    const journal = await season.startSeason(asAdmin(), plan);
    assert.equal(journal.status, "done");
    assert.deepEqual(journal.targetRowsAdded, ["j-eight"]);

    const jh = await peek(sheetPath(JH));
    assert.deepEqual(
      jh.athletes.map((a) => [a.id, a.grade]),
      [["j-seven", "8"]]
    );
    const varsity = await peek(sheetPath(VARSITY));
    const moved = varsity.athletes.find((a) => a.id === "j-eight");
    assert.deepEqual(moved, {
      id: "j-eight",
      uid: "eight",
      firstName: "Eli",
      lastName: "Eighth",
      level: VARSITY,
      grade: "9",
    });
    assert.equal(varsity.athletes.length, 4);
    // The varsity sheet stayed in its own season.
    assert.equal(varsity.seasonId, season.newRolloverId(VARSITY, NOW));

    const profile = await peek("athletes/eight/profile/main");
    assert.equal(profile.inactiveTeams[JH].reason, "movedUp");
    assert.equal(profile.inactiveTeams[JH].to, VARSITY);
    // Stored membership and maxes are left as they were; the app derives the
    // new team from inactiveTeams when it reads the profile.
    assert.equal(profile.team, JH);
    assert.deepEqual(profile.tm, profileDoc("x", "y", JH).tm);

    const sessions = await peekAll("athletes/eight/sessions");
    assert.deepEqual(sessions.a, {
      lift: "squat",
      team: VARSITY,
      est1rm: 200,
      movedFromTeam: JH,
      movedBy: plan.rolloverId,
    });
    assert.equal(sessions.b.team, VARSITY);
    assert.deepEqual(sessions.c, { lift: "bench", est1rm: 100 });
  });

  test("someone already on the varsity sheet is not added twice", async () => {
    await env.withSecurityRulesDisabled((ctx) =>
      updateDoc(doc(ctx.firestore(), sheetPath(VARSITY)), {
        athletes: [...lastSeasonSheet().athletes, row("v-eli", "eli", "EIGHTH ", "8")],
      })
    );
    await season.startSeason(asAdmin(), varsityPlan());
    const journal = await season.startSeason(asAdmin(), jhPlan());
    assert.deepEqual(journal.targetRowsAdded, []);
    const varsity = await peek(sheetPath(VARSITY));
    assert.equal(varsity.athletes.filter((a) => a.lastName.trim() === "EIGHTH").length, 1);
    assert.equal(varsity.athletes.length, 4);
  });

  test("undo brings them back, and varsity cannot be undone before junior high", async () => {
    const vPlan = varsityPlan();
    await season.startSeason(asAdmin(), vPlan);
    const plan = jhPlan();
    await season.startSeason(asAdmin(), plan);
    const group = [VARSITY, JH];

    await assert.rejects(season.undoSeason(asAdmin(), vPlan.rolloverId, group), {
      code: "season/undo-other-first",
    });

    const journal = await season.undoSeason(asAdmin(), plan.rolloverId, group);
    assert.equal(journal.status, "undone");
    const jh = await peek(sheetPath(JH));
    assert.deepEqual(
      jh.athletes.map((a) => [a.id, a.grade]),
      [
        ["j-eight", "8"],
        ["j-seven", "7"],
      ]
    );
    assert.deepEqual(jh.records, jhSheet().records);
    assert.equal((await peek("athletes/eight/profile/main")).inactiveTeams[JH], undefined);
    assert.deepEqual(await peekAll("athletes/eight/sessions"), {
      a: { lift: "squat", team: JH, est1rm: 200 },
      b: { lift: "bench", team: JH, est1rm: 120 },
      c: { lift: "bench", est1rm: 100 },
    });
    const varsity = await peek(sheetPath(VARSITY));
    assert.equal(varsity.athletes.some((a) => a.id === "j-eight"), false);
    assert.equal((await peek("config/seasons")).teams[JH], undefined);

    // Now varsity can be undone too.
    await season.undoSeason(asAdmin(), vPlan.rolloverId, group);
    assert.equal((await peek("config/seasons")).teams[VARSITY], undefined);
  });

  test("a moved row that already has varsity attendance stays on undo", async () => {
    await season.startSeason(asAdmin(), varsityPlan());
    const plan = jhPlan();
    await season.startSeason(asAdmin(), plan);
    await newBuildSave(asCoach(), VARSITY, season.newRolloverId(VARSITY, NOW), {
      dates: ["2026-12-07"],
      records: { "j-eight": { "2026-12-07": true } },
    });
    await season.undoSeason(asAdmin(), plan.rolloverId, [VARSITY, JH]);
    const varsity = await peek(sheetPath(VARSITY));
    assert.equal(varsity.athletes.some((a) => a.id === "j-eight"), true);
  });
});

describe("undoing a start", () => {
  beforeEach(seedVarsity);

  test("puts the old sheet back and keeps what was added since", async () => {
    const plan = varsityPlan();
    await season.startSeason(asAdmin(), plan);
    // A week into the new season: a new day, a mark, and a new athlete.
    const sheet = await peek(sheetPath(VARSITY));
    await newBuildSave(asCoach(), VARSITY, plan.rolloverId, {
      dates: ["2026-12-07"],
      athletes: [...sheet.athletes, row("r-new", "Ned", "New", "9")],
      records: { "r-junior": { "2026-12-07": true }, "r-new": { "2026-12-07": true } },
      lockedDates: { "2026-12-07": true },
    });

    const journal = await season.undoSeason(asAdmin(), plan.rolloverId, [VARSITY, JH]);
    assert.equal(journal.status, "undone");

    const restored = await peek(sheetPath(VARSITY));
    assert.deepEqual(restored.dates, ["2026-02-10", "2026-05-21", "2026-12-07"]);
    assert.deepEqual(
      restored.athletes.map((a) => [a.id, a.grade ?? ""]),
      [
        ["r-senior", "12"],
        ["r-junior", "11"],
        ["r-soph", "10"],
        ["r-quit", "10"],
        ["r-paper", ""],
        ["r-new", "9"],
      ]
    );
    assert.deepEqual(restored.records["r-junior"], {
      "2026-02-10": true,
      "2026-05-21": false,
      "2026-12-07": true,
    });
    assert.deepEqual(restored.records["r-senior"], { "2026-02-10": true, "2026-05-21": true });
    assert.deepEqual(restored.records["r-new"], { "2026-12-07": true });
    assert.deepEqual(restored.lockedDates, { "2026-02-10": true, "2026-12-07": true });
    assert.deepEqual(restored.reviewedDuplicatePairKeys, ["a|b"]);
    // It carries a season id of its own, so tabs opened during the undone
    // season cannot save over it, and neither can builds from before seasons.
    assert.equal(restored.seasonId, `before-${plan.rolloverId}`);
    await assertFails(newBuildSave(asCoach(), VARSITY, plan.rolloverId, { dates: [] }));
    await assertFails(oldBuildSave(asCoach(), VARSITY, { dates: [] }));
    await assertSucceeds(newBuildSave(asCoach(), VARSITY, restored.seasonId, { dates: restored.dates }));

    assert.equal((await peek("config/seasons")).teams[VARSITY], undefined);
    assert.deepEqual(await peek("athletes/senior/profile/main"), {
      ...profileDoc("Sam", "Senior", VARSITY),
      inactiveTeams: {},
    });
    // The archive is kept.
    assert.notEqual(await peek(`seasonArchives/${plan.rolloverId}`), null);

    await assert.rejects(season.undoSeason(asAdmin(), plan.rolloverId, [VARSITY, JH]), {
      code: "season/already-undone",
    });
    // And the team can be started again afterwards.
    const again = varsityPlan({ nowMs: NOW + 900000 });
    assert.equal((await season.startSeason(asAdmin(), again)).status, "done");
  });

  test("leaves alone an athlete a coach hid or restored by hand since", async () => {
    const plan = varsityPlan();
    await season.startSeason(asAdmin(), plan);
    await env.withSecurityRulesDisabled((ctx) =>
      updateDoc(doc(ctx.firestore(), "athletes/quit/profile/main"), {
        inactiveTeams: { [VARSITY]: { reason: "left", by: "coach" } },
      })
    );
    await season.undoSeason(asAdmin(), plan.rolloverId, [VARSITY, JH]);
    assert.deepEqual((await peek("athletes/quit/profile/main")).inactiveTeams[VARSITY], {
      reason: "left",
      by: "coach",
    });
  });

  test("an interrupted undo stays resumable via activeUndo and blocks new starts until finished", async () => {
    const plan = varsityPlan();
    await season.startSeason(asAdmin(), plan);
    await assert.rejects(
      season.undoSeason(asAdmin(), plan.rolloverId, [VARSITY, JH], (progress) => {
        if (progress.step === "profiles") throw new Error("connection lost");
      })
    );
    assert.equal((await peek(`seasonRollovers/${plan.rolloverId}`)).status, "undoing");
    // The Seasons screen finds the unfinished undo through activeUndo.
    assert.equal((await peek("config/seasons")).teams[VARSITY].activeUndo, plan.rolloverId);
    // Starting another season is refused while the undo is unfinished.
    const conflicting = varsityPlan({
      nowMs: NOW + 60000,
      label: "2028",
      startDate: "2027-01-05",
      today: "2027-01-05",
    });
    await assert.rejects(season.startSeason(asAdmin(), conflicting), {
      code: "season/another-running",
    });
    const journal = await season.undoSeason(asAdmin(), plan.rolloverId, [VARSITY, JH]);
    assert.equal(journal.status, "undone");
    assert.equal((await peek("config/seasons")).teams[VARSITY], undefined);
    assert.equal((await peek(sheetPath(VARSITY))).athletes.length, 5);
    assert.deepEqual((await peek("athletes/senior/profile/main")).inactiveTeams, {});
  });

  test("only the latest start of a team can be undone, and only by an admin", async () => {
    const first = varsityPlan();
    await season.startSeason(asAdmin(), first);
    const second = varsityPlan({
      nowMs: NOW + 120000,
      label: "2028",
      startDate: "2027-12-05",
      today: "2027-12-05",
      leaving: [],
    });
    await season.startSeason(asAdmin(), second);
    await assert.rejects(season.undoSeason(asAdmin(), first.rolloverId, [VARSITY, JH]), {
      code: "season/not-latest",
    });
    await assert.rejects(season.undoSeason(asCoach(), second.rolloverId, [VARSITY, JH]), {
      code: "season/not-allowed",
    });
    // Undoing the second one returns to the first season, not to none.
    await season.undoSeason(asAdmin(), second.rolloverId, [VARSITY, JH]);
    const entry = (await peek("config/seasons")).teams[VARSITY];
    assert.equal(entry.label, "2027");
    assert.equal((await peek(sheetPath(VARSITY))).seasonId, first.rolloverId);
  });
});
