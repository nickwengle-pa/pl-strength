import { doc, getDoc } from "firebase/firestore";
import { getFunctions, httpsCallable } from "firebase/functions";
import {
  fb,
  formatTeamLabel,
  type AttendanceSheet,
  type Lift,
  type Profile,
  type ProgramOutlineRecord,
  type RosterEntry,
  type SessionRecord,
  type Team,
  type Unit,
} from "./db";
import type { AthleteAttendanceSummary } from "./aiReport";

const LIFT_KEYS: readonly Lift[] = ["bench", "squat", "deadlift"];

const extractCallableError = (err: unknown, fallback: string): Error => {
  const message =
    err && typeof err === "object" && "message" in err && typeof (err as any).message === "string"
      ? (err as any).message.replace(/^FirebaseError:\s*/i, "").trim()
      : "";
  return new Error(message || fallback);
};

// ---------------------------------------------------------------------------
// 1. Progression & Deload Advisor
// ---------------------------------------------------------------------------

export type LiftProgressionAction = "increase" | "hold" | "deload" | "build_baseline";

export type LiftProgressionAdvice = {
  action: LiftProgressionAction;
  currentTm: number | null;
  suggestedTm: number | null;
  delta: number;
  missedTargetCount: number;
  est1rmDelta: number | null;
  signal: string;
  reason: string;
};

export type AthleteProgressionAdvice = {
  overallStatus: "progressing" | "steady" | "plateau_watch" | "deload_recommended";
  summary: string;
  accessoryCue: string;
  unit: Unit;
  lifts: Record<Lift, LiftProgressionAdvice>;
  model?: string;
  metricsHash?: string;
};

export type ProgressionAdviceResponse = {
  advice: AthleteProgressionAdvice;
  cached: boolean;
  remainingToday: number;
  dailyLimit: number;
};

export function buildProgressionMetricsInput(args: {
  profile: Profile;
  sessions: SessionRecord[];
  attendance: AthleteAttendanceSummary | null;
  team?: Team | null;
  outline?: ProgramOutlineRecord | null;
}) {
  const { profile, sessions, attendance, team, outline } = args;
  const now = Date.now();
  const unit: Unit = profile.unit === "kg" ? "kg" : "lb";
  const resolvedTeam = team ?? profile.team ?? null;
  const teamLabel = resolvedTeam ? formatTeamLabel(resolvedTeam) : "Strength Program";

  const lifts: Record<Lift, unknown> = {
    bench: {},
    squat: {},
    deadlift: {},
  };

  for (const key of LIFT_KEYS) {
    const sortedDesc = sessions
      .filter((s) => s.lift === key && s.type !== "remax")
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .slice(0, 6);

    lifts[key] = {
      currentTm:
        typeof profile.tm?.[key] === "number" && Number.isFinite(profile.tm[key])
          ? profile.tm[key]
          : null,
      currentWeek: profile.liftWeeks?.[key] ?? profile.currentWeek ?? 1,
      currentCycle: profile.liftCycles?.[key] ?? profile.currentCycle ?? 1,
      recentSessions: sortedDesc.map((s) => ({
        week: s.week ?? 1,
        cycle: s.cycle ?? 1,
        tm: typeof s.tm === "number" ? s.tm : null,
        amrapWeight: typeof s.amrap?.weight === "number" ? s.amrap.weight : null,
        amrapReps: typeof s.amrap?.reps === "number" ? s.amrap.reps : null,
        est1rm: typeof s.est1rm === "number" ? Math.round(s.est1rm * 10) / 10 : null,
        pr: s.pr === true,
        daysAgo:
          typeof s.createdAt === "number" && Number.isFinite(s.createdAt)
            ? Math.max(0, Math.round((now - s.createdAt) / (1000 * 60 * 60 * 24)))
            : null,
      })),
    };
  }

  const accessories: string[] = [];
  if (outline) {
    const collect = (label: string, list?: Array<{ name?: string; prescription?: string }>) => {
      (list ?? []).slice(0, 4).forEach((item) => {
        if (item?.name) {
          accessories.push(
            `${label}: ${item.name}${item.prescription ? ` (${item.prescription})` : ""}`
          );
        }
      });
    };
    collect("Bench", outline.benchAccessory);
    collect("Squat", outline.squatAccessory);
    collect("Deadlift", outline.deadliftAccessory);
  }

  let attendanceOut = null;
  if (attendance && attendance.total > 0) {
    const recent6 = attendance.dates.slice(0, 6);
    attendanceOut = {
      present: attendance.present,
      total: attendance.total,
      recent6Present: recent6.filter((d) => d.present).length,
      recent6Total: recent6.length,
    };
  }

  return {
    unit,
    teamLabel,
    lifts,
    attendance: attendanceOut,
    accessories: accessories.slice(0, 12),
  };
}

export async function loadCachedProgressionAdvice(
  athleteUid: string
): Promise<AthleteProgressionAdvice | null> {
  const database = fb.db;
  if (!database || !athleteUid) return null;
  try {
    const snap = await getDoc(doc(database, "athletes", athleteUid, "aiInsights", "progression"));
    if (!snap.exists()) return null;
    const data = snap.data() as { advice?: AthleteProgressionAdvice };
    if (data?.advice?.summary && data?.advice?.lifts) {
      return data.advice;
    }
    return null;
  } catch {
    return null;
  }
}

export async function requestProgressionAdvice(args: {
  athleteUid: string;
  metrics: ReturnType<typeof buildProgressionMetricsInput>;
  forceRefresh?: boolean;
}): Promise<ProgressionAdviceResponse> {
  const app = fb.app;
  if (!app) {
    throw new Error("Firebase is unavailable. Check your connection and try again.");
  }
  const callable = httpsCallable<
    {
      athleteUid: string;
      metrics: ReturnType<typeof buildProgressionMetricsInput>;
      forceRefresh: boolean;
    },
    ProgressionAdviceResponse
  >(getFunctions(app), "adviseAthleteProgression");

  try {
    const res = await callable({
      athleteUid: args.athleteUid,
      metrics: args.metrics,
      forceRefresh: args.forceRefresh === true,
    });
    return res.data;
  } catch (err) {
    throw extractCallableError(err, "Could not analyze progression right now.");
  }
}

// ---------------------------------------------------------------------------
// 2. Natural-Language Coach Roster Assistant (Anonymous Alias Mapping)
// ---------------------------------------------------------------------------

export type RosterAliasEntry = {
  alias: string;
  uid: string;
  name: string;
  team?: Team;
};

export type AnonymizedRosterRow = {
  alias: string;
  gradYear: number | null;
  unit: Unit;
  week: 1 | 2 | 3 | null;
  cycle: number | null;
  daysSinceLastLift: number | null;
  sessions: number;
  prs: number;
  attPct: number | null;
  attPresent: number | null;
  attTotal: number | null;
  attLast6: number | null;
  attLast6Total: number | null;
  benchTm: number | null;
  benchBest1rm: number | null;
  benchDelta1rm: number | null;
  squatTm: number | null;
  squatBest1rm: number | null;
  squatDelta1rm: number | null;
  deadliftTm: number | null;
  deadliftBest1rm: number | null;
  deadliftDelta1rm: number | null;
};

export type RosterAssistantAnswer = {
  answer: string;
  bullets: string[];
  referencedAliases: string[];
  draftMessage: string;
  model?: string;
};

export type RosterAssistantResponse = {
  result: RosterAssistantAnswer;
  remainingToday: number;
  dailyLimit: number;
};

export function buildAnonymizedRosterSnapshot(args: {
  rosterRows: RosterEntry[];
  profilesByUid?: Record<string, Profile>;
  sessionsByUid: Record<string, SessionRecord[]>;
  attendanceSheet: AttendanceSheet | null;
  teamLabel: string;
  seasonLabel: string;
}): {
  snapshot: {
    teamLabel: string;
    seasonLabel: string;
    athletes: AnonymizedRosterRow[];
  };
  aliasMap: Record<string, RosterAliasEntry>;
} {
  const { rosterRows, profilesByUid = {}, sessionsByUid, attendanceSheet, teamLabel, seasonLabel } =
    args;
  const now = Date.now();
  const aliasMap: Record<string, RosterAliasEntry> = {};

  const sortedAttendanceDates = attendanceSheet
    ? [...attendanceSheet.dates].sort((a, b) => b.localeCompare(a))
    : [];
  const last6Dates = sortedAttendanceDates.slice(0, 6);

  const athletes: AnonymizedRosterRow[] = rosterRows.slice(0, 150).map((row, index) => {
    const alias = `A${String(index + 1).padStart(2, "0")}`;
    const fullName =
      [row.firstName, row.lastName].filter(Boolean).join(" ").trim() || "Unnamed Athlete";
    aliasMap[alias] = {
      alias,
      uid: row.uid,
      name: fullName,
      team: row.team,
    };

    const profile = profilesByUid[row.uid];
    const sessions = (sessionsByUid[row.uid] ?? []).sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)
    );
    const latestSession = sessions[0];
    const latestTs = latestSession?.createdAt;
    const daysSinceLastLift =
      typeof latestTs === "number" && Number.isFinite(latestTs)
        ? Math.max(0, Math.round((now - latestTs) / (1000 * 60 * 60 * 24)))
        : null;
    const prs = sessions.filter((s) => s.pr === true).length;

    const liftStats = (lift: Lift) => {
      const list = sessions
        .filter((s) => s.lift === lift && typeof s.est1rm === "number" && s.est1rm > 0)
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
      const latestLiftSession = list[list.length - 1];
      const tmFromProfile = profile?.tm?.[lift];
      const tm =
        typeof tmFromProfile === "number" && Number.isFinite(tmFromProfile)
          ? tmFromProfile
          : typeof latestLiftSession?.tm === "number" && Number.isFinite(latestLiftSession.tm)
          ? latestLiftSession.tm
          : null;
      if (list.length === 0) {
        return { tm, best: null, delta: null };
      }
      const best = Math.round(Math.max(...list.map((s) => s.est1rm ?? 0)) * 10) / 10;
      const first = list[0]?.est1rm ?? 0;
      const last = list[list.length - 1]?.est1rm ?? 0;
      const delta = list.length >= 2 ? Math.round((last - first) * 10) / 10 : null;
      return { tm, best, delta };
    };

    const bench = liftStats("bench");
    const squat = liftStats("squat");
    const deadlift = liftStats("deadlift");

    let attPct: number | null = null;
    let attPresent: number | null = null;
    let attTotal: number | null = null;
    let attLast6: number | null = null;
    let attLast6Total: number | null = null;

    if (attendanceSheet && sortedAttendanceDates.length > 0) {
      const sheetAthlete =
        attendanceSheet.athletes.find((a) => a.uid === row.uid) ??
        attendanceSheet.athletes.find(
          (a) =>
            a.firstName.trim().toLowerCase() === (row.firstName ?? "").trim().toLowerCase() &&
            a.lastName.trim().toLowerCase() === (row.lastName ?? "").trim().toLowerCase()
        );
      if (sheetAthlete) {
        const rec = attendanceSheet.records[sheetAthlete.id] ?? {};
        attTotal = sortedAttendanceDates.length;
        attPresent = sortedAttendanceDates.filter((d) => rec[d] === true).length;
        attPct = attTotal > 0 ? Math.round((attPresent / attTotal) * 100) : null;
        attLast6Total = last6Dates.length;
        attLast6 = last6Dates.filter((d) => rec[d] === true).length;
      }
    }

    const weekVal = profile?.currentWeek ?? latestSession?.week;
    const cycleVal = profile?.currentCycle ?? latestSession?.cycle;

    return {
      alias,
      gradYear:
        typeof profile?.graduationYear === "number" && Number.isFinite(profile.graduationYear)
          ? Math.floor(profile.graduationYear)
          : null,
      unit: (profile?.unit ?? row.unit) === "kg" ? "kg" : "lb",
      week: weekVal === 1 || weekVal === 2 || weekVal === 3 ? weekVal : null,
      cycle: typeof cycleVal === "number" && Number.isFinite(cycleVal) ? cycleVal : null,
      daysSinceLastLift,
      sessions: sessions.length,
      prs,
      attPct,
      attPresent,
      attTotal,
      attLast6,
      attLast6Total,
      benchTm: bench.tm,
      benchBest1rm: bench.best,
      benchDelta1rm: bench.delta,
      squatTm: squat.tm,
      squatBest1rm: squat.best,
      squatDelta1rm: squat.delta,
      deadliftTm: deadlift.tm,
      deadliftBest1rm: deadlift.best,
      deadliftDelta1rm: deadlift.delta,
    };
  });

  return {
    snapshot: { teamLabel, seasonLabel, athletes },
    aliasMap,
  };
}

/** Replaces `{{A01}}` or standalone `A01` tokens with real athlete names locally. */
export function replaceRosterAliases(
  text: string,
  aliasMap: Record<string, RosterAliasEntry>
): string {
  return text
    .replace(/\{\{\s*(A\d{1,4})\s*\}\}/g, (match, code) => aliasMap[code]?.name ?? match)
    .replace(/\b(A\d{2,4})\b/g, (match, code) => aliasMap[code]?.name ?? match);
}

export async function askRosterAssistant(args: {
  question: string;
  snapshot: {
    teamLabel: string;
    seasonLabel: string;
    athletes: AnonymizedRosterRow[];
  };
}): Promise<RosterAssistantResponse> {
  const app = fb.app;
  if (!app) {
    throw new Error("Firebase is unavailable. Check your connection and try again.");
  }
  const callable = httpsCallable<
    {
      question: string;
      snapshot: typeof args.snapshot;
    },
    RosterAssistantResponse
  >(getFunctions(app), "askRosterAssistant");

  try {
    const res = await callable({
      question: args.question.trim().slice(0, 260),
      snapshot: args.snapshot,
    });
    return res.data;
  } catch (err) {
    throw extractCallableError(err, "Could not answer that roster question right now.");
  }
}

// ---------------------------------------------------------------------------
// 3. Athlete Session Helper (Quick-Text / Voice Log + 5/3/1 Q&A)
// ---------------------------------------------------------------------------

export type ParsedWorkoutLog = {
  lift: Lift | null;
  amrapReps: number | null;
  note: string;
  confidence: "high" | "medium" | "low";
  summary: string;
};

export type ParseLogResponse = {
  mode: "parse_log";
  parsed: ParsedWorkoutLog;
  remainingToday: number;
  dailyLimit: number;
};

export type ProgramQaResponse = {
  mode: "ask_program";
  reply: {
    answer: string;
    keyTakeaway: string;
    offTopic: boolean;
  };
  remainingToday: number;
  dailyLimit: number;
};

export async function parseQuickWorkoutLog(args: {
  text: string;
  currentLift: Lift;
  currentWeek: 1 | 2 | 3;
  unit: Unit;
  plannedAmrapWeight?: number | null;
}): Promise<ParseLogResponse> {
  const app = fb.app;
  if (!app) {
    throw new Error("Firebase is unavailable. Check your connection and try again.");
  }
  const callable = httpsCallable<Record<string, unknown>, ParseLogResponse>(
    getFunctions(app),
    "athleteSessionHelper"
  );
  try {
    const res = await callable({
      mode: "parse_log",
      text: args.text.trim().slice(0, 260),
      currentLift: args.currentLift,
      currentWeek: args.currentWeek,
      unit: args.unit,
      plannedAmrapWeight: args.plannedAmrapWeight ?? null,
    });
    return res.data;
  } catch (err) {
    throw extractCallableError(err, "Could not parse your workout log right now.");
  }
}

export async function askProgramCoach(args: {
  question: string;
  currentLift: Lift;
  currentWeek: 1 | 2 | 3;
  unit: Unit;
  tm?: number | null;
  plannedAmrapWeight?: number | null;
  accessoriesForLift?: string[];
  turfWarmup?: string[];
}): Promise<ProgramQaResponse> {
  const app = fb.app;
  if (!app) {
    throw new Error("Firebase is unavailable. Check your connection and try again.");
  }
  const callable = httpsCallable<Record<string, unknown>, ProgramQaResponse>(
    getFunctions(app),
    "athleteSessionHelper"
  );
  try {
    const res = await callable({
      mode: "ask_program",
      question: args.question.trim().slice(0, 260),
      currentLift: args.currentLift,
      currentWeek: args.currentWeek,
      unit: args.unit,
      programContext: {
        tm: args.tm ?? null,
        plannedAmrapWeight: args.plannedAmrapWeight ?? null,
        accessoriesForLift: args.accessoriesForLift ?? [],
        turfWarmup: args.turfWarmup ?? [],
      },
    });
    return res.data;
  } catch (err) {
    throw extractCallableError(err, "Could not answer that training question right now.");
  }
}
