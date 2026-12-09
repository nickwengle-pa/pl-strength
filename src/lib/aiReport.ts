import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  type Timestamp,
} from "firebase/firestore";
import { getFunctions, httpsCallable } from "firebase/functions";
import {
  fb,
  formatTeamLabel,
  type Profile,
  type SessionRecord,
  type Team,
} from "./db";

export type AthleteAttendanceSummary = {
  present: number;
  total: number;
  dates: { date: string; present: boolean }[];
};

export type AthleteReportNarrative = {
  headline: string;
  summary: string;
  highlights: string[];
  nextCycleFocus: string[];
  coachFocus?: string;
  metricsHash?: string;
  model?: string;
  source?: "ai" | "coach";
  includeInReport?: boolean;
  updatedAt?: number;
  updatedByName?: string;
};

export type AnonymizedLiftMetrics = {
  startTm: number | null;
  currentTm: number | null;
  startEst1rm: number | null;
  bestEst1rm: number | null;
  latestEst1rm: number | null;
  sessions: number;
  prs: number;
  latestAmrapWeight: number | null;
  latestAmrapReps: number | null;
};

export type AnonymizedAthleteMetrics = {
  teamLabel: string;
  seasonLabel: string;
  unit: "lb" | "kg";
  gradYear: number | null;
  totalSessions: number;
  totalPrs: number;
  monthsActive: number | null;
  lifts: Record<"bench" | "squat" | "deadlift", AnonymizedLiftMetrics>;
  attendance: {
    present: number;
    total: number;
    pct: number | null;
    recent6Present: number;
    recent6Total: number;
  } | null;
};

export type DraftNarrativeResponse = {
  narrative: AthleteReportNarrative;
  cached: boolean;
  remainingToday: number;
  dailyLimit: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
};

const LIFT_KEYS = ["bench", "squat", "deadlift"] as const;
const REPORT_NOTES_SUBCOLLECTION = "reportNotes";

const round1 = (value: number | null | undefined): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 10) / 10;
};

const toMillis = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && "toMillis" in value) {
    try {
      return (value as Timestamp).toMillis();
    } catch {
      return undefined;
    }
  }
  return undefined;
};

export function sanitizeReportNoteKey(seasonKey?: string | null): string {
  const cleaned = (seasonKey ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 80);
  return cleaned || "all";
}

/**
 * Replaces the privacy-preserving `{{NAME}}` token locally in the browser
 * so student names never have to be transmitted to the LLM API.
 */
export function interpolateAthleteName(
  text: string,
  firstName?: string | null
): string {
  const replacement = (firstName ?? "").trim() || "This athlete";
  return text.replace(/\{\{\s*NAME\s*\}\}/gi, replacement);
}

export function resolveNarrativeForDisplay(
  narrative: AthleteReportNarrative,
  firstName?: string | null
): AthleteReportNarrative {
  return {
    ...narrative,
    headline: interpolateAthleteName(narrative.headline, firstName),
    summary: interpolateAthleteName(narrative.summary, firstName),
    highlights: narrative.highlights.map((item) =>
      interpolateAthleteName(item, firstName)
    ),
    nextCycleFocus: narrative.nextCycleFocus.map((item) =>
      interpolateAthleteName(item, firstName)
    ),
  };
}

/**
 * Builds an anonymized numeric/categorical snapshot of an athlete's 5/3/1
 * performance. Deliberately omits names, emails, UIDs, and passcodes.
 */
export function buildAnonymizedAthleteMetrics(args: {
  profile: Profile;
  sessions: SessionRecord[];
  attendance: AthleteAttendanceSummary | null;
  team?: Team | null;
  seasonLabel?: string | null;
}): AnonymizedAthleteMetrics {
  const { profile, sessions, attendance, team, seasonLabel } = args;
  const resolvedTeam = team ?? profile.team ?? null;
  const teamLabel = resolvedTeam ? formatTeamLabel(resolvedTeam) : "Strength Program";
  const unit: "lb" | "kg" = profile.unit === "kg" ? "kg" : "lb";

  const buckets: Record<(typeof LIFT_KEYS)[number], SessionRecord[]> = {
    bench: [],
    squat: [],
    deadlift: [],
  };

  let earliestTs: number | null = null;
  let latestTs: number | null = null;
  let totalPrs = 0;

  for (const session of sessions) {
    if (session.pr) totalPrs += 1;
    if (typeof session.createdAt === "number" && Number.isFinite(session.createdAt)) {
      if (earliestTs === null || session.createdAt < earliestTs) earliestTs = session.createdAt;
      if (latestTs === null || session.createdAt > latestTs) latestTs = session.createdAt;
    }
    const lift = session.lift as (typeof LIFT_KEYS)[number];
    if (LIFT_KEYS.includes(lift)) {
      buckets[lift].push(session);
    }
  }

  const lifts = {} as AnonymizedAthleteMetrics["lifts"];
  for (const lift of LIFT_KEYS) {
    const sortedDesc = [...buckets[lift]].sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)
    );
    const latest = sortedDesc[0] ?? null;
    const earliest = sortedDesc.length ? sortedDesc[sortedDesc.length - 1] : null;
    let bestEst: number | null = null;
    let prs = 0;
    for (const s of sortedDesc) {
      if (s.pr) prs += 1;
      if (typeof s.est1rm === "number" && Number.isFinite(s.est1rm) && s.est1rm > 0) {
        if (bestEst === null || s.est1rm > bestEst) bestEst = s.est1rm;
      }
    }
    lifts[lift] = {
      startTm: round1(earliest?.tm),
      currentTm: round1(profile.tm?.[lift]),
      startEst1rm: round1(earliest?.est1rm),
      bestEst1rm: round1(bestEst),
      latestEst1rm: round1(latest?.est1rm),
      sessions: sortedDesc.length,
      prs,
      latestAmrapWeight: round1(latest?.amrap?.weight),
      latestAmrapReps:
        typeof latest?.amrap?.reps === "number" && Number.isFinite(latest.amrap.reps)
          ? Math.max(0, Math.floor(latest.amrap.reps))
          : null,
    };
  }

  let monthsActive: number | null = null;
  if (earliestTs !== null && latestTs !== null && latestTs >= earliestTs) {
    monthsActive = Math.round(((latestTs - earliestTs) / (1000 * 60 * 60 * 24 * 30.4375)) * 10) / 10;
  }

  let attendanceOut: AnonymizedAthleteMetrics["attendance"] = null;
  if (attendance && attendance.total > 0) {
    const recent6 = attendance.dates.slice(0, 6);
    const recent6Present = recent6.filter((d) => d.present).length;
    attendanceOut = {
      present: attendance.present,
      total: attendance.total,
      pct: Math.round((attendance.present / attendance.total) * 100),
      recent6Present,
      recent6Total: recent6.length,
    };
  }

  const gradYear =
    typeof profile.graduationYear === "number" &&
    Number.isFinite(profile.graduationYear)
      ? Math.floor(profile.graduationYear)
      : null;

  return {
    teamLabel,
    seasonLabel: (seasonLabel ?? "").trim() || "Current View",
    unit,
    gradYear,
    totalSessions: sessions.length,
    totalPrs,
    monthsActive,
    lifts,
    attendance: attendanceOut,
  };
}

export async function loadAthleteReportNote(
  athleteUid: string,
  noteKey = "all"
): Promise<AthleteReportNarrative | null> {
  const database = fb.db;
  if (!database || !athleteUid) return null;
  try {
    const ref = doc(
      database,
      "athletes",
      athleteUid,
      REPORT_NOTES_SUBCOLLECTION,
      sanitizeReportNoteKey(noteKey)
    );
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;
    const headline = typeof data.headline === "string" ? data.headline.trim() : "";
    const summary = typeof data.summary === "string" ? data.summary.trim() : "";
    if (!headline && !summary) return null;
    return {
      headline,
      summary,
      highlights: Array.isArray(data.highlights)
        ? data.highlights.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [],
      nextCycleFocus: Array.isArray(data.nextCycleFocus)
        ? data.nextCycleFocus.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [],
      coachFocus: typeof data.coachFocus === "string" ? data.coachFocus : "",
      metricsHash: typeof data.metricsHash === "string" ? data.metricsHash : undefined,
      model: typeof data.model === "string" ? data.model : undefined,
      source: data.source === "coach" ? "coach" : "ai",
      includeInReport: data.includeInReport !== false,
      updatedAt: toMillis(data.updatedAt),
      updatedByName: typeof data.updatedByName === "string" ? data.updatedByName : undefined,
    };
  } catch (err) {
    console.warn("Failed to load athlete report note", err);
    return null;
  }
}

export async function saveAthleteReportNote(
  athleteUid: string,
  noteKey: string,
  narrative: AthleteReportNarrative
): Promise<void> {
  const database = fb.db;
  if (!database || !athleteUid) {
    throw new Error("Firebase is unavailable. Cannot save report note right now.");
  }
  const ref = doc(
    database,
    "athletes",
    athleteUid,
    REPORT_NOTES_SUBCOLLECTION,
    sanitizeReportNoteKey(noteKey)
  );
  const currentUid = fb.auth?.currentUser?.uid ?? null;
  const currentName =
    fb.auth?.currentUser?.displayName ||
    fb.auth?.currentUser?.email ||
    currentUid ||
    "Coach";

  await setDoc(
    ref,
    {
      headline: narrative.headline.trim().slice(0, 120),
      summary: narrative.summary.trim().slice(0, 700),
      highlights: narrative.highlights
        .map((x) => x.trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 4),
      nextCycleFocus: narrative.nextCycleFocus
        .map((x) => x.trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 4),
      coachFocus: (narrative.coachFocus ?? "").trim().slice(0, 160),
      ...(narrative.metricsHash ? { metricsHash: narrative.metricsHash } : {}),
      ...(narrative.model ? { model: narrative.model } : {}),
      source: "coach",
      includeInReport: narrative.includeInReport !== false,
      updatedAt: serverTimestamp(),
      updatedBy: currentUid,
      updatedByName: currentName,
    },
    { merge: true }
  );
}

export async function deleteAthleteReportNote(
  athleteUid: string,
  noteKey = "all"
): Promise<void> {
  const database = fb.db;
  if (!database || !athleteUid) return;
  const ref = doc(
    database,
    "athletes",
    athleteUid,
    REPORT_NOTES_SUBCOLLECTION,
    sanitizeReportNoteKey(noteKey)
  );
  await deleteDoc(ref);
}

export async function draftAthleteReportNarrative(args: {
  athleteUid: string;
  noteKey?: string;
  metrics: AnonymizedAthleteMetrics;
  coachFocus?: string;
  forceRefresh?: boolean;
}): Promise<DraftNarrativeResponse> {
  const app = fb.app;
  if (!app) {
    throw new Error("Firebase is unavailable. Check your connection and try again.");
  }
  const callable = httpsCallable<
    {
      athleteUid: string;
      noteKey: string;
      metrics: AnonymizedAthleteMetrics;
      coachFocus: string;
      forceRefresh: boolean;
    },
    DraftNarrativeResponse
  >(getFunctions(app), "generateAthleteReportNarrative");

  try {
    const result = await callable({
      athleteUid: args.athleteUid,
      noteKey: sanitizeReportNoteKey(args.noteKey),
      metrics: args.metrics,
      coachFocus: (args.coachFocus ?? "").trim().slice(0, 160),
      forceRefresh: args.forceRefresh === true,
    });
    return result.data;
  } catch (err: any) {
    const message =
      typeof err?.message === "string" && err.message.trim()
        ? err.message.replace(/^FirebaseError:\s*/i, "").trim()
        : "Could not draft AI summary right now.";
    throw new Error(message);
  }
}
