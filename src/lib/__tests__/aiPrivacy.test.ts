import { describe, expect, it } from "vitest";
import {
  buildAnonymizedRosterSnapshot,
  buildProgressionMetricsInput,
  replaceRosterAliases,
} from "../aiCoachClient";
import {
  buildAnonymizedAthleteMetrics,
  interpolateAthleteName,
  resolveNarrativeForDisplay,
  sanitizeReportNoteKey,
} from "../aiReport";
import type {
  AttendanceSheet,
  Profile,
  ProgramOutlineRecord,
  RosterEntry,
  SessionRecord,
} from "../db";

describe("AI report privacy & interpolation (aiReport.ts)", () => {
  it("sanitizes Firestore report note keys safely", () => {
    expect(sanitizeReportNoteKey("2026-fall_season")).toBe("2026-fall_season");
    expect(sanitizeReportNoteKey("../../etc/passwd")).toBe("etcpasswd");
    expect(sanitizeReportNoteKey("   ")).toBe("all");
    expect(sanitizeReportNoteKey(null)).toBe("all");
    expect(sanitizeReportNoteKey("a".repeat(120)).length).toBe(80);
  });

  it("interpolates {{NAME}} locally with case-insensitivity and fallback", () => {
    expect(interpolateAthleteName("{{NAME}} hit a PR! {{ name }} rocks.", "Jordan")).toBe(
      "Jordan hit a PR! Jordan rocks."
    );
    expect(interpolateAthleteName("{{NAME}} stayed consistent.", "")).toBe(
      "This athlete stayed consistent."
    );

    const resolved = resolveNarrativeForDisplay(
      {
        headline: "{{NAME}} strong month",
        summary: "{{NAME}} improved across all lifts.",
        highlights: ["{{NAME}} hit 3 PRs"],
        nextCycleFocus: ["Keep {{NAME}} on +5 lb bench jumps"],
      },
      "Taylor"
    );
    expect(resolved.headline).toBe("Taylor strong month");
    expect(resolved.summary).toBe("Taylor improved across all lifts.");
    expect(resolved.highlights[0]).toBe("Taylor hit 3 PRs");
    expect(resolved.nextCycleFocus[0]).toBe("Keep Taylor on +5 lb bench jumps");
  });

  it("builds anonymized athlete metrics with zero PII", () => {
    const profile: Profile = {
      uid: "secret-uid-999",
      firstName: "Morgan",
      lastName: "SecretLastName",
      team: "football-varsity",
      unit: "lb",
      graduationYear: 2028,
      accessCode: "9876",
      tm: { bench: 185, squat: 255, deadlift: 305 },
    };

    const sessions: SessionRecord[] = [
      {
        id: "s2",
        uid: "secret-uid-999",
        lift: "bench",
        week: 3,
        cycle: 2,
        tm: 185,
        unit: "lb",
        warmups: [],
        work: [],
        amrap: { weight: 175, reps: 5 },
        est1rm: 204.1,
        pr: true,
        createdAt: Date.UTC(2026, 2, 1),
      },
      {
        id: "s1",
        uid: "secret-uid-999",
        lift: "bench",
        week: 1,
        cycle: 1,
        tm: 175,
        unit: "lb",
        warmups: [],
        work: [],
        amrap: { weight: 150, reps: 8 },
        est1rm: 189.9,
        pr: false,
        createdAt: Date.UTC(2026, 0, 1),
      },
    ];

    const metrics = buildAnonymizedAthleteMetrics({
      profile,
      sessions,
      attendance: {
        present: 9,
        total: 10,
        dates: [
          { date: "2026-03-01", present: true },
          { date: "2026-02-27", present: false },
          { date: "2026-02-25", present: true },
        ],
      },
      seasonLabel: "Winter 2026",
    });

    const serialized = JSON.stringify(metrics);
    expect(serialized).not.toContain("Morgan");
    expect(serialized).not.toContain("SecretLastName");
    expect(serialized).not.toContain("secret-uid-999");
    expect(serialized).not.toContain("9876");

    expect(metrics.totalSessions).toBe(2);
    expect(metrics.totalPrs).toBe(1);
    expect(metrics.lifts.bench).toMatchObject({
      startTm: 175,
      currentTm: 185,
      startEst1rm: 189.9,
      bestEst1rm: 204.1,
      latestEst1rm: 204.1,
      sessions: 2,
      prs: 1,
      latestAmrapWeight: 175,
      latestAmrapReps: 5,
    });
    expect(metrics.attendance).toEqual({
      present: 9,
      total: 10,
      pct: 90,
      recent6Present: 2,
      recent6Total: 3,
    });
  });
});

describe("AI Coach client privacy & alias mapping (aiCoachClient.ts)", () => {
  it("builds progression input excluding remax sessions and stripping PII", () => {
    const profile: Profile = {
      uid: "ath-secret-42",
      firstName: "Casey",
      lastName: "Hidden",
      team: "football-varsity",
      unit: "lb",
      currentWeek: 2,
      currentCycle: 3,
      tm: { bench: 200, squat: 280, deadlift: 320 },
    };

    const sessions: SessionRecord[] = [
      {
        id: "r1",
        uid: "ath-secret-42",
        lift: "bench",
        type: "remax",
        week: 1,
        cycle: 3,
        tm: 200,
        unit: "lb",
        warmups: [],
        work: [],
        amrap: { weight: 230, reps: 1 },
        est1rm: 230,
        createdAt: Date.now() - 1000 * 60 * 60 * 24,
      },
      {
        id: "w1",
        uid: "ath-secret-42",
        lift: "bench",
        week: 2,
        cycle: 3,
        tm: 200,
        unit: "lb",
        warmups: [],
        work: [],
        amrap: { weight: 180, reps: 6 },
        est1rm: 215.96,
        pr: true,
        createdAt: Date.now() - 2 * 1000 * 60 * 60 * 24,
      },
    ];

    const outline: ProgramOutlineRecord = {
      team: "football-varsity",
      benchAccessory: [{ name: "Incline DB Press", prescription: "3x10" }],
      squatAccessory: [{ name: "Bulgarian Split Squat", prescription: "3x8" }],
      deadliftAccessory: [{ name: "RDL", prescription: "3x8" }],
    } as ProgramOutlineRecord;

    const input = buildProgressionMetricsInput({
      profile,
      sessions,
      attendance: null,
      outline,
    });

    const serialized = JSON.stringify(input);
    expect(serialized).not.toContain("Casey");
    expect(serialized).not.toContain("Hidden");
    expect(serialized).not.toContain("ath-secret-42");

    const bench = input.lifts.bench as { recentSessions: Array<{ est1rm: number | null }> };
    expect(bench.recentSessions).toHaveLength(1);
    expect(bench.recentSessions[0].est1rm).toBe(216);
    expect(input.accessories).toContain("Bench: Incline DB Press (3x10)");
  });

  it("anonymizes roster snapshots with A01/A02 codes and restores names locally", () => {
    const rosterRows: RosterEntry[] = [
      {
        uid: "uid-alpha",
        firstName: "Chris",
        lastName: "Vance",
        team: "football-varsity",
        unit: "lb",
      },
      {
        uid: "uid-beta",
        firstName: "Devon",
        lastName: "Brooks",
        team: "football-varsity",
        unit: "lb",
      },
    ];

    const profilesByUid: Record<string, Profile> = {
      "uid-alpha": {
        uid: "uid-alpha",
        firstName: "Chris",
        lastName: "Vance",
        team: "football-varsity",
        unit: "lb",
        graduationYear: 2027,
        currentWeek: 2,
        currentCycle: 4,
        tm: { bench: 215, squat: 300, deadlift: 350 },
      },
    };

    const sessionsByUid: Record<string, SessionRecord[]> = {
      "uid-alpha": [
        {
          id: "a1",
          uid: "uid-alpha",
          lift: "squat",
          week: 1,
          cycle: 3,
          tm: 290,
          unit: "lb",
          warmups: [],
          work: [],
          amrap: { weight: 245, reps: 8 },
          est1rm: 310,
          createdAt: Date.UTC(2026, 0, 10),
        },
        {
          id: "a2",
          uid: "uid-alpha",
          lift: "squat",
          week: 2,
          cycle: 4,
          tm: 300,
          unit: "lb",
          warmups: [],
          work: [],
          amrap: { weight: 270, reps: 7 },
          est1rm: 335,
          pr: true,
          createdAt: Date.UTC(2026, 2, 10),
        },
      ],
    };

    const attendanceSheet: AttendanceSheet = {
      team: "football-varsity",
      dates: ["2026-03-01", "2026-03-03", "2026-03-05"],
      athletes: [
        {
          id: "row-1",
          uid: "uid-alpha",
          firstName: "Chris",
          lastName: "Vance",
          level: "football-varsity",
        },
        {
          id: "row-2",
          firstName: "Devon",
          lastName: "Brooks",
          level: "football-varsity",
        },
      ],
      records: {
        "row-1": { "2026-03-01": true, "2026-03-03": true, "2026-03-05": false },
        "row-2": { "2026-03-01": true, "2026-03-03": true, "2026-03-05": true },
      },
      sessionSelections: {},
      sessionsByDate: {},
      sessionLocks: {},
      lockedDates: {},
    };

    const { snapshot, aliasMap } = buildAnonymizedRosterSnapshot({
      rosterRows,
      profilesByUid,
      sessionsByUid,
      attendanceSheet,
      teamLabel: "Football",
      seasonLabel: "Spring 2026",
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("Chris");
    expect(serialized).not.toContain("Vance");
    expect(serialized).not.toContain("Devon");
    expect(serialized).not.toContain("Brooks");
    expect(serialized).not.toContain("uid-alpha");
    expect(serialized).not.toContain("uid-beta");

    expect(snapshot.athletes).toHaveLength(2);
    expect(snapshot.athletes[0]).toMatchObject({
      alias: "A01",
      gradYear: 2027,
      squatTm: 300,
      squatBest1rm: 335,
      squatDelta1rm: 25,
      attPresent: 2,
      attTotal: 3,
      attPct: 67,
    });
    expect(snapshot.athletes[1]).toMatchObject({
      alias: "A02",
      attPresent: 3,
      attTotal: 3,
      attPct: 100,
    });

    const rendered = replaceRosterAliases(
      "{{A01}} led squat gains (+25 lb) while A02 had 100% attendance. Keep {{A99}} untouched.",
      aliasMap
    );
    expect(rendered).toBe(
      "Chris Vance led squat gains (+25 lb) while Devon Brooks had 100% attendance. Keep {{A99}} untouched."
    );
  });
});
