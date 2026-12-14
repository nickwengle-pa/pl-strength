import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type DocumentSnapshot,
  type Firestore,
  type Timestamp,
} from "firebase/firestore";
import { resolveHandles, toMillis } from "./client";
import { createReadCache } from "./readCache";
import { normalizeTeam, type Team } from "./teams";

// ---- Attendance sheets ----

export type AttendanceLevel = Team;

export type AttendanceAthlete = {
  id: string;
  uid?: string;
  firstName: string;
  lastName: string;
  level: AttendanceLevel;
  number?: string;
  grade?: string;
  height?: string;
  weight?: string;
  position?: string;
  letter?: string;
};

export type AttendanceSession = {
  key: string;
  label: string;
};

export type AttendanceSessionsByDate = Record<string, AttendanceSession[]>;
export type AttendanceSessionLocksByDate = Record<string, Record<string, boolean>>;
export type AttendanceSessionSelectionsByAthleteDate = Record<
  string,
  Record<string, string>
>;

export const ATTENDANCE_DEFAULT_SESSION_LABELS = [
  "After School",
  "Evening",
  "Summer",
] as const;

export const buildDefaultAttendanceSessions = (): AttendanceSession[] =>
  ATTENDANCE_DEFAULT_SESSION_LABELS.map((label, index) => ({
    key: attendanceSessionKeyForIndex(index),
    label,
  }));

export type AttendanceSheet = {
  team: Team;
  dates: string[];
  athletes: AttendanceAthlete[];
  records: Record<string, Record<string, boolean>>;
  sessionSelections: AttendanceSessionSelectionsByAthleteDate;
  sessionsByDate: AttendanceSessionsByDate;
  sessionLocks: AttendanceSessionLocksByDate;
  lockedDates: Record<string, boolean>;
  reviewedDuplicatePairKeys?: string[];
  updatedAt?: number;
  // The season this copy of the sheet was loaded in (null before a team's
  // first season). Sent back with every save, so a copy from an earlier season
  // can never be written over the current one. Keep it when copying a sheet.
  seasonId?: string | null;
};

/** Thrown when a sheet save or lock comes from a copy loaded in an earlier season. */
export class AttendanceSeasonChangedError extends Error {
  code = "attendance/season-changed" as const;
  constructor() {
    super(
      "A new season was started for this team, so this change was not saved. The page now shows the new sheet."
    );
    this.name = "AttendanceSeasonChangedError";
  }
}

export const isAttendanceSeasonChanged = (
  err: unknown
): err is AttendanceSeasonChangedError =>
  (err as { code?: unknown } | null)?.code === "attendance/season-changed";

export type AttendanceTeamStatus = {
  team: Team;
  dates: string[];
  sessionsByDate: AttendanceSessionsByDate;
  sessionLocks: AttendanceSessionLocksByDate;
  lockedDates: Record<string, boolean>;
  updatedAt?: number;
};

export type AttendanceCheckinStatus = "pending" | "approved" | "rejected";

export type AttendanceCheckin = {
  id: string;
  team: Team;
  date: string;
  dayKey: string;
  sessionKey?: string;
  sessionLabel?: string;
  uid: string;
  athleteId?: string;
  firstName?: string;
  lastName?: string;
  status: AttendanceCheckinStatus;
  submittedAt?: number;
  reviewedAt?: number;
  reviewedBy?: string;
  reviewedByName?: string;
};

const ATTENDANCE_STORAGE_PREFIX = "pl.attendance.";
const ATTENDANCE_STATUS_COLLECTION = "attendanceStatus";
export const ATTENDANCE_CHECKINS_COLLECTION = "attendanceCheckins";

const attendanceStorageKey = (team: Team): string =>
  `${ATTENDANCE_STORAGE_PREFIX}${team}`;

const defaultAttendanceSheet = (team: Team): AttendanceSheet => ({
  team,
  dates: [],
  athletes: [],
  records: {},
  sessionSelections: {},
  sessionsByDate: {},
  sessionLocks: {},
  lockedDates: {},
  reviewedDuplicatePairKeys: [],
  updatedAt: undefined,
  seasonId: null,
});

const readSheetSeasonId = (data: unknown): string | null => {
  const value = (data as { seasonId?: unknown } | null | undefined)?.seasonId;
  return typeof value === "string" && value ? value : null;
};

const formatLocalDateInput = (value: Date): string => {
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60000);
  const year = local.getFullYear();
  const month = `${local.getMonth() + 1}`.padStart(2, "0");
  const day = `${local.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const attendanceStatusDocRef = (database: Firestore, team: Team) =>
  doc(database, ATTENDANCE_STATUS_COLLECTION, team);

const buildAttendanceDayKey = (team: Team, date: string): string => `${team}__${date}`;

const encodeAttendanceDocIdPart = (value: string): string =>
  value.replace(/[^a-zA-Z0-9_-]/g, "_");

const attendanceCheckinDocId = (team: Team, date: string, uid: string): string =>
  `${encodeAttendanceDocIdPart(team)}__${encodeAttendanceDocIdPart(
    date
  )}__${encodeAttendanceDocIdPart(uid)}`;

const attendanceCheckinDocRef = (
  database: Firestore,
  team: Team,
  date: string,
  uid: string
) => doc(database, ATTENDANCE_CHECKINS_COLLECTION, attendanceCheckinDocId(team, date, uid));

const attendanceSessionKeyForIndex = (index: number): string => `session-${index + 1}`;

const sanitizeAttendanceSessionKey = (value: unknown): string | undefined => {
  const raw = sanitizeAttendanceDetail(value, 60);
  if (!raw) return undefined;
  const normalized = raw.replace(/[^a-zA-Z0-9_-]/g, "-");
  return normalized || undefined;
};

const normalizeAttendanceSessionsByDate = (
  dates: string[],
  rawSessionsByDate: unknown
): AttendanceSessionsByDate => {
  const source =
    rawSessionsByDate &&
    typeof rawSessionsByDate === "object" &&
    !Array.isArray(rawSessionsByDate)
      ? (rawSessionsByDate as Record<string, unknown>)
      : {};
  const sessionsByDate: AttendanceSessionsByDate = {};
  dates.forEach((date) => {
    const rawSessions = source[date];
    const normalizedSessions: AttendanceSession[] = [];
    const seenKeys = new Set<string>();

    if (Array.isArray(rawSessions)) {
      rawSessions.forEach((entry, index) => {
        let keyCandidate: string | undefined;
        let labelCandidate: string | undefined;
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          keyCandidate = sanitizeAttendanceSessionKey((entry as Record<string, unknown>).key);
          labelCandidate = sanitizeAttendanceDetail(
            (entry as Record<string, unknown>).label,
            60
          );
        } else if (typeof entry === "string" || typeof entry === "number") {
          labelCandidate = sanitizeAttendanceDetail(entry, 60);
        }
        const fallbackLabel =
          ATTENDANCE_DEFAULT_SESSION_LABELS[index] ?? `Session ${index + 1}`;
        const label = labelCandidate ?? fallbackLabel;
        let key = keyCandidate ?? attendanceSessionKeyForIndex(index);
        while (seenKeys.has(key)) {
          key = `${key}-${seenKeys.size + 1}`;
        }
        seenKeys.add(key);
        normalizedSessions.push({ key, label });
      });
    }

    sessionsByDate[date] =
      normalizedSessions.length > 0
        ? normalizedSessions
        : [{ key: attendanceSessionKeyForIndex(0), label: "After School" }];
  });
  return sessionsByDate;
};

const normalizeAttendanceSessionLocksByDate = (
  dates: string[],
  sessionsByDate: AttendanceSessionsByDate,
  rawSessionLocks: unknown,
  rawLockedDates: unknown
): AttendanceSessionLocksByDate => {
  const locksSource =
    rawSessionLocks &&
    typeof rawSessionLocks === "object" &&
    !Array.isArray(rawSessionLocks)
      ? (rawSessionLocks as Record<string, unknown>)
      : {};
  const lockedSource =
    rawLockedDates &&
    typeof rawLockedDates === "object" &&
    !Array.isArray(rawLockedDates)
      ? (rawLockedDates as Record<string, unknown>)
      : {};
  const sessionLocks: AttendanceSessionLocksByDate = {};
  dates.forEach((date) => {
    const lockAllForDate = lockedSource[date] === true;
    const rowSource =
      locksSource[date] &&
      typeof locksSource[date] === "object" &&
      !Array.isArray(locksSource[date])
        ? (locksSource[date] as Record<string, unknown>)
        : {};
    const row: Record<string, boolean> = {};
    (sessionsByDate[date] ?? []).forEach((session) => {
      row[session.key] = lockAllForDate || rowSource[session.key] === true;
    });
    sessionLocks[date] = row;
  });
  return sessionLocks;
};

const deriveAttendanceLockedDatesFromSessionLocks = (
  dates: string[],
  sessionsByDate: AttendanceSessionsByDate,
  sessionLocks: AttendanceSessionLocksByDate,
  rawLockedDates: unknown
): Record<string, boolean> => {
  const explicitLockedDates = normalizeAttendanceLockedDates(dates, rawLockedDates);
  const lockedDates: Record<string, boolean> = {};
  dates.forEach((date) => {
    const sessions = sessionsByDate[date] ?? [];
    const rowLocks = sessionLocks[date] ?? {};
    const allLocked =
      sessions.length > 0 && sessions.every((session) => rowLocks[session.key] === true);
    lockedDates[date] = explicitLockedDates[date] === true || allLocked;
  });
  return lockedDates;
};

const normalizeAttendanceSessionState = (
  dates: string[],
  rawSessionsByDate: unknown,
  rawSessionLocks: unknown,
  rawLockedDates: unknown
): {
  sessionsByDate: AttendanceSessionsByDate;
  sessionLocks: AttendanceSessionLocksByDate;
  lockedDates: Record<string, boolean>;
} => {
  const sessionsByDate = normalizeAttendanceSessionsByDate(dates, rawSessionsByDate);
  const sessionLocks = normalizeAttendanceSessionLocksByDate(
    dates,
    sessionsByDate,
    rawSessionLocks,
    rawLockedDates
  );
  const lockedDates = deriveAttendanceLockedDatesFromSessionLocks(
    dates,
    sessionsByDate,
    sessionLocks,
    rawLockedDates
  );
  return { sessionsByDate, sessionLocks, lockedDates };
};

const resolveFirstUnlockedAttendanceSession = (
  sessions: AttendanceSession[],
  sessionLocks: Record<string, boolean>
): AttendanceSession | null =>
  sessions.find((session) => sessionLocks[session.key] !== true) ?? null;

const normalizeAttendanceLockedDates = (
  dates: string[],
  raw: unknown
): Record<string, boolean> => {
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const allowed = new Set(dates);
  const lockedDates: Record<string, boolean> = {};
  dates.forEach((date) => {
    lockedDates[date] = source[date] === true;
  });
  Object.entries(source).forEach(([date, value]) => {
    if (!allowed.has(date) || value !== true) return;
    lockedDates[date] = true;
  });
  return lockedDates;
};

const normalizeAttendanceTeamStatus = (
  input: any,
  team: Team
): AttendanceTeamStatus => {
  const rawDates = Array.isArray(input?.dates) ? input.dates : [];
  const dates: string[] = Array.from(
    new Set(
      rawDates
        .map((value: unknown) =>
          typeof value === "string" ? value.trim().slice(0, 40) : ""
        )
        .filter((value: string) => value.length > 0)
    )
  );
  const sessionState = normalizeAttendanceSessionState(
    dates,
    input?.sessionsByDate,
    input?.sessionLocks,
    input?.lockedDates
  );
  const updatedAt = toMillis(input?.updatedAt) || undefined;
  return {
    team,
    dates,
    sessionsByDate: sessionState.sessionsByDate,
    sessionLocks: sessionState.sessionLocks,
    lockedDates: sessionState.lockedDates,
    updatedAt,
  };
};

const normalizeAttendanceCheckin = (
  input: any,
  id: string
): AttendanceCheckin | null => {
  if (!input || typeof input !== "object") return null;
  const team = normalizeTeam(input.team);
  const date = typeof input.date === "string" ? input.date.trim().slice(0, 40) : "";
  const uid = typeof input.uid === "string" ? input.uid.trim() : "";
  const dayKey =
    typeof input.dayKey === "string" && input.dayKey.trim()
      ? input.dayKey.trim().slice(0, 120)
      : team && date
      ? buildAttendanceDayKey(team, date)
      : "";
  const status: AttendanceCheckinStatus =
    input.status === "approved" || input.status === "rejected" ? input.status : "pending";
  if (!team || !date || !uid || !dayKey) return null;
  return {
    id,
    team,
    date,
    dayKey,
    sessionKey: sanitizeAttendanceSessionKey(input.sessionKey),
    sessionLabel: sanitizeAttendanceDetail(input.sessionLabel, 60),
    uid,
    athleteId:
      typeof input.athleteId === "string" && input.athleteId.trim()
        ? input.athleteId.trim()
        : undefined,
    firstName:
      typeof input.firstName === "string" && input.firstName.trim()
        ? sanitizeName(input.firstName)
        : undefined,
    lastName:
      typeof input.lastName === "string" && input.lastName.trim()
        ? sanitizeName(input.lastName)
        : undefined,
    status,
    submittedAt: toMillis(input.submittedAt) || undefined,
    reviewedAt: toMillis(input.reviewedAt) || undefined,
    reviewedBy:
      typeof input.reviewedBy === "string" && input.reviewedBy.trim()
        ? input.reviewedBy.trim()
        : undefined,
    reviewedByName:
      typeof input.reviewedByName === "string" && input.reviewedByName.trim()
        ? sanitizeName(input.reviewedByName)
        : undefined,
  };
};

const readAttendanceLocal = (team: Team): AttendanceSheet | null => {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(attendanceStorageKey(team));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return normalizeAttendanceSheet(parsed, team);
  } catch (_) {
    return null;
  }
};

const writeAttendanceLocal = (sheet: AttendanceSheet) => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      attendanceStorageKey(sheet.team),
      JSON.stringify(sheet)
    );
  } catch (_) {
    // ignore storage issues
  }
};

const sanitizeName = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().slice(0, 60);
  return trimmed;
};

const sanitizeAttendanceDetail = (
  value: unknown,
  maxLength = 40
): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    const normalized = String(value).trim().slice(0, maxLength);
    return normalized.length > 0 ? normalized : undefined;
  }
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().slice(0, maxLength);
  return normalized.length > 0 ? normalized : undefined;
};

const ATTENDANCE_FIRST_NAME_ALIAS_GROUPS = [
  ["matthew", "matt", "mat"],
  ["michael", "mike", "mikey"],
  ["christopher", "chris"],
  ["nicholas", "nick"],
  ["jonathan", "jon", "johnny"],
  ["anthony", "tony"],
  ["benjamin", "ben"],
  ["andrew", "andy", "drew"],
  ["daniel", "dan", "danny"],
  ["joseph", "joe", "joey"],
] as const;

const ATTENDANCE_FIRST_NAME_ALIAS_LOOKUP: Record<string, string> =
  ATTENDANCE_FIRST_NAME_ALIAS_GROUPS.reduce<Record<string, string>>((acc, group) => {
    const canonical = group[0];
    group.forEach((value) => {
      acc[value] = canonical;
    });
    return acc;
  }, {});

const normalizeAttendanceNameToken = (value: unknown): string => {
  const normalized = sanitizeName(value).toLowerCase().replace(/[^a-z]/g, "");
  return normalized;
};

const normalizeAttendanceFirstNameAliasKey = (value: unknown): string => {
  const token = normalizeAttendanceNameToken(value);
  if (!token) return "";
  return ATTENDANCE_FIRST_NAME_ALIAS_LOOKUP[token] ?? token;
};

const areAttendanceNamesEquivalent = (
  firstA: unknown,
  lastA: unknown,
  firstB: unknown,
  lastB: unknown
): boolean => {
  const normalizedLastA = normalizeAttendanceNameToken(lastA);
  const normalizedLastB = normalizeAttendanceNameToken(lastB);
  if (!normalizedLastA || !normalizedLastB || normalizedLastA !== normalizedLastB) {
    return false;
  }
  const normalizedFirstA = normalizeAttendanceFirstNameAliasKey(firstA);
  const normalizedFirstB = normalizeAttendanceFirstNameAliasKey(firstB);
  return Boolean(normalizedFirstA && normalizedFirstA === normalizedFirstB);
};

const isGeneratedAttendanceAthleteId = (id: string): boolean => id.startsWith("uid-");

const attendanceAthleteMergeScore = (athlete: AttendanceAthlete): number => {
  let score = 0;
  if (!isGeneratedAttendanceAthleteId(athlete.id)) score += 25;
  if (athlete.uid) score += 10;
  if (athlete.number) score += 2;
  if (athlete.grade) score += 2;
  if (athlete.height) score += 1;
  if (athlete.weight) score += 1;
  if (athlete.position) score += 1;
  if (athlete.letter) score += 1;
  if (athlete.firstName) score += 1;
  if (athlete.lastName) score += 1;
  return score;
};

const shouldMergeAttendanceAthletes = (
  primary: AttendanceAthlete,
  candidate: AttendanceAthlete
): boolean => {
  if (primary.id === candidate.id) return true;
  if (primary.level !== candidate.level) return false;
  if (primary.uid && candidate.uid) {
    return primary.uid === candidate.uid;
  }
  if (!primary.uid && !candidate.uid) return false;
  if (
    primary.number &&
    candidate.number &&
    primary.number.trim() &&
    candidate.number.trim() &&
    primary.number.trim() !== candidate.number.trim()
  ) {
    return false;
  }
  if (
    primary.grade &&
    candidate.grade &&
    primary.grade.trim() &&
    candidate.grade.trim() &&
    primary.grade.trim() !== candidate.grade.trim()
  ) {
    return false;
  }
  return areAttendanceNamesEquivalent(
    primary.firstName,
    primary.lastName,
    candidate.firstName,
    candidate.lastName
  );
};

const choosePreferredName = (primary: string, candidate: string): string => {
  const a = sanitizeName(primary);
  const b = sanitizeName(candidate);
  if (!a) return b;
  if (!b) return a;
  if (normalizeAttendanceFirstNameAliasKey(a) === normalizeAttendanceFirstNameAliasKey(b)) {
    return b.length > a.length ? b : a;
  }
  return a;
};

const mergeAttendanceAthleteProfile = (
  primary: AttendanceAthlete,
  candidate: AttendanceAthlete
): AttendanceAthlete => ({
  ...primary,
  uid: primary.uid ?? candidate.uid,
  firstName: choosePreferredName(primary.firstName, candidate.firstName),
  lastName: sanitizeName(primary.lastName || candidate.lastName),
  number: primary.number ?? candidate.number,
  grade: primary.grade ?? candidate.grade,
  height: primary.height ?? candidate.height,
  weight: primary.weight ?? candidate.weight,
  position: primary.position ?? candidate.position,
  letter: primary.letter ?? candidate.letter,
});

const normalizeAttendanceRecords = (
  athletes: AttendanceAthlete[],
  dates: string[],
  raw: unknown
): Record<string, Record<string, boolean>> => {
  const records: Record<string, Record<string, boolean>> = {};
  const source =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const dateSet = new Set(dates);
  athletes.forEach((athlete) => {
    const athleteSource = source[athlete.id];
    const row: Record<string, boolean> = {};
    if (
      athleteSource &&
      typeof athleteSource === "object" &&
      !Array.isArray(athleteSource)
    ) {
      Object.entries(athleteSource as Record<string, unknown>).forEach(
        ([date, value]) => {
          if (dateSet.has(date)) {
            row[date] = value === true;
          }
        }
      );
    }
    dates.forEach((date) => {
      if (!(date in row)) {
        row[date] = false;
      }
    });
    records[athlete.id] = row;
  });
  return records;
};

const normalizeAttendanceSessionSelections = (
  athletes: AttendanceAthlete[],
  dates: string[],
  sessionsByDate: AttendanceSessionsByDate,
  records: Record<string, Record<string, boolean>>,
  raw: unknown
): AttendanceSessionSelectionsByAthleteDate => {
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const selections: AttendanceSessionSelectionsByAthleteDate = {};

  athletes.forEach((athlete) => {
    const athleteSource = source[athlete.id];
    const sourceRow =
      athleteSource &&
      typeof athleteSource === "object" &&
      !Array.isArray(athleteSource)
        ? (athleteSource as Record<string, unknown>)
        : {};
    const row: Record<string, string> = {};

    dates.forEach((date) => {
      if (records[athlete.id]?.[date] !== true) return;
      const sessionsForDate = sessionsByDate[date] ?? [];
      if (sessionsForDate.length === 0) return;

      const explicitSessionKey = sanitizeAttendanceSessionKey(sourceRow[date]);
      if (
        explicitSessionKey &&
        sessionsForDate.some((session) => session.key === explicitSessionKey)
      ) {
        row[date] = explicitSessionKey;
        return;
      }

      row[date] = sessionsForDate[0].key;
    });

    selections[athlete.id] = row;
  });

  return selections;
};

const sanitizeAttendanceDuplicatePairKey = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || !trimmed.includes("__")) return "";
  const parts = trimmed.split("__");
  if (parts.length !== 2) return "";
  const normalized = parts
    .map((part) => part.trim().replace(/[^a-zA-Z0-9_-]/g, ""))
    .sort();
  if (!normalized[0] || !normalized[1]) return "";
  return `${normalized[0]}__${normalized[1]}`;
};

const normalizeAttendanceReviewedDuplicatePairKeys = (raw: unknown): string[] => {
  const source = Array.isArray(raw) ? raw : [];
  const next: string[] = [];
  const seen = new Set<string>();
  source.forEach((entry) => {
    const key = sanitizeAttendanceDuplicatePairKey(entry);
    if (!key || seen.has(key)) return;
    seen.add(key);
    next.push(key);
  });
  return next;
};

const dedupeAttendanceAthletesAndRecords = (
  athletes: AttendanceAthlete[],
  dates: string[],
  records: Record<string, Record<string, boolean>>,
  rawSessionSelections: AttendanceSessionSelectionsByAthleteDate,
  sessionsByDate: AttendanceSessionsByDate
): {
  athletes: AttendanceAthlete[];
  records: Record<string, Record<string, boolean>>;
  sessionSelections: AttendanceSessionSelectionsByAthleteDate;
} => {
  if (athletes.length <= 1) {
    const normalizedRecords = normalizeAttendanceRecords(athletes, dates, records);
    const normalizedSelections = normalizeAttendanceSessionSelections(
      athletes,
      dates,
      sessionsByDate,
      normalizedRecords,
      rawSessionSelections
    );
    return {
      athletes,
      records: normalizedRecords,
      sessionSelections: normalizedSelections,
    };
  }

  const sorted = [...athletes].sort(
    (a, b) => attendanceAthleteMergeScore(b) - attendanceAthleteMergeScore(a)
  );
  const nextAthletes: AttendanceAthlete[] = [];
  const nextRecords: Record<string, Record<string, boolean>> = {};
  const nextRawSelections: AttendanceSessionSelectionsByAthleteDate = {};

  sorted.forEach((athlete) => {
    const existingIndex = nextAthletes.findIndex((row) =>
      shouldMergeAttendanceAthletes(row, athlete)
    );
    const athleteRecord = records[athlete.id] ?? {};
    const athleteSelections = rawSessionSelections[athlete.id] ?? {};

    if (existingIndex < 0) {
      nextAthletes.push(athlete);
      nextRecords[athlete.id] = { ...athleteRecord };
      nextRawSelections[athlete.id] = { ...athleteSelections };
      return;
    }

    const primary = nextAthletes[existingIndex];
    const merged = mergeAttendanceAthleteProfile(primary, athlete);
    nextAthletes[existingIndex] = merged;
    const primaryId = primary.id;
    const mergedRecord = { ...(nextRecords[primaryId] ?? {}) };
    dates.forEach((date) => {
      mergedRecord[date] = Boolean(mergedRecord[date] || athleteRecord[date]);
    });
    nextRecords[primaryId] = mergedRecord;
    const mergedSelections = { ...(nextRawSelections[primaryId] ?? {}) };
    Object.entries(athleteSelections).forEach(([date, sessionKey]) => {
      if (!mergedSelections[date] && sessionKey) {
        mergedSelections[date] = sessionKey;
      }
    });
    nextRawSelections[primaryId] = mergedSelections;
  });

  const normalizedRecords = normalizeAttendanceRecords(nextAthletes, dates, nextRecords);
  const normalizedSelections = normalizeAttendanceSessionSelections(
    nextAthletes,
    dates,
    sessionsByDate,
    normalizedRecords,
    nextRawSelections
  );

  return {
    athletes: nextAthletes,
    records: normalizedRecords,
    sessionSelections: normalizedSelections,
  };
};

const normalizeAttendanceSheet = (
  input: any,
  team: Team
): AttendanceSheet => {
  const rawDates = Array.isArray(input?.dates) ? input.dates : [];
  const dates: string[] = Array.from(
    new Set(
      rawDates
        .map((value: unknown) =>
          typeof value === "string" ? value.trim().slice(0, 40) : ""
        )
        .filter((value: string) => value.length > 0)
    )
  );

  const rawAthletes = Array.isArray(input?.athletes) ? input.athletes : [];
  const athletes: AttendanceAthlete[] = rawAthletes
    .map((item: any) => {
      if (!item || typeof item !== "object") return null;
      const id =
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : null;
      const uid =
        typeof item.uid === "string" && item.uid.trim() ? item.uid.trim() : undefined;
      const firstName = sanitizeName((item as any).firstName);
      const lastName = sanitizeName((item as any).lastName);
      const level = normalizeTeam((item as any).level) ?? team;
      if (!id || (!firstName && !lastName)) return null;
      const number = sanitizeAttendanceDetail((item as any).number, 20);
      const grade = sanitizeAttendanceDetail((item as any).grade, 20);
      const height = sanitizeAttendanceDetail((item as any).height, 20);
      const weight = sanitizeAttendanceDetail((item as any).weight, 20);
      const position = sanitizeAttendanceDetail((item as any).position, 30);
      const letter = sanitizeAttendanceDetail((item as any).letter, 10);
      return {
        id,
        ...(uid ? { uid } : {}),
        firstName,
        lastName,
        level,
        ...(number ? { number } : {}),
        ...(grade ? { grade } : {}),
        ...(height ? { height } : {}),
        ...(weight ? { weight } : {}),
        ...(position ? { position } : {}),
        ...(letter ? { letter } : {}),
      };
    })
    .filter((item: any): item is AttendanceAthlete => item !== null);

  const updatedAtRaw = input?.updatedAt;
  let updatedAt: number | undefined;
  if (typeof updatedAtRaw === "number" && Number.isFinite(updatedAtRaw)) {
    updatedAt = updatedAtRaw;
  } else if (
    updatedAtRaw &&
    typeof (updatedAtRaw as any).toMillis === "function"
  ) {
    try {
      updatedAt = (updatedAtRaw as any).toMillis();
    } catch (_) {
      updatedAt = undefined;
    }
  }

  const sessionState = normalizeAttendanceSessionState(
    dates,
    input?.sessionsByDate,
    input?.sessionLocks,
    input?.lockedDates
  );
  const records = normalizeAttendanceRecords(athletes, dates, input?.records ?? {});
  const sessionSelections = normalizeAttendanceSessionSelections(
    athletes,
    dates,
    sessionState.sessionsByDate,
    records,
    input?.sessionSelections
  );
  const reviewedDuplicatePairKeys = normalizeAttendanceReviewedDuplicatePairKeys(
    input?.reviewedDuplicatePairKeys
  );
  const deduped = dedupeAttendanceAthletesAndRecords(
    athletes,
    dates,
    records,
    sessionSelections,
    sessionState.sessionsByDate
  );

  return {
    team,
    dates,
    athletes: deduped.athletes,
    records: deduped.records,
    sessionSelections: deduped.sessionSelections,
    sessionsByDate: sessionState.sessionsByDate,
    sessionLocks: sessionState.sessionLocks,
    lockedDates: sessionState.lockedDates,
    reviewedDuplicatePairKeys,
    updatedAt,
    seasonId: readSheetSeasonId(input),
  };
};

const attendanceDocRef = (database: Firestore, team: Team) =>
  doc(database, "attendance", team);

// Locks and check-in reviews work on the sheet as it is on the server, so they
// cannot write stale marks. `expectedSeasonId` (the season the page was showing)
// stops them acting on a date from a season that has since been closed.
type AttendanceSeasonGuard = { expectedSeasonId?: string | null };

const assertAttendanceSeason = (
  snap: DocumentSnapshot,
  guard: AttendanceSeasonGuard | undefined
) => {
  if (!guard || guard.expectedSeasonId === undefined) return;
  const stored = snap.exists() ? readSheetSeasonId(snap.data()) : null;
  if (stored !== (guard.expectedSeasonId ?? null)) {
    throw new AttendanceSeasonChangedError();
  }
};

const sheetReads = createReadCache<DocumentSnapshot>();

export async function loadAttendanceSheet(
  team: Team,
  options?: { fresh?: boolean }
): Promise<AttendanceSheet> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    return readAttendanceLocal(team) ?? defaultAttendanceSheet(team);
  }

  try {
    const ref = attendanceDocRef(database, team);
    if (options?.fresh) sheetReads.invalidate(team);
    const snap = await sheetReads.read(handles.auth?.currentUser, team, () => getDoc(ref));
    if (!snap.exists()) {
      const fallback = readAttendanceLocal(team) ?? defaultAttendanceSheet(team);
      return fallback;
    }
    const normalized = normalizeAttendanceSheet(snap.data(), team);
    writeAttendanceLocal(normalized);
    return normalized;
  } catch (err) {
    console.warn(`loadAttendanceSheet failed for ${team}`, err);
    return readAttendanceLocal(team) ?? defaultAttendanceSheet(team);
  }
}

export async function saveAttendanceSheet(
  sheet: AttendanceSheet,
  options?: { requireRemote?: boolean }
): Promise<void> {
  const handles = resolveHandles();
  const database = handles?.db;
  const requireRemote = options?.requireRemote === true;
  if (!database && requireRemote) {
    throw new Error("Firebase is not available to sync attendance right now.");
  }

  const cleanDates = Array.from(
    new Set(sheet.dates.map((value) => value.trim()).filter(Boolean))
  );
  const cleanAthletes = sheet.athletes
    .map((athlete) => {
      const uid =
        typeof athlete.uid === "string" && athlete.uid.trim() ? athlete.uid.trim() : undefined;
      const number = sanitizeAttendanceDetail(athlete.number, 20);
      const grade = sanitizeAttendanceDetail(athlete.grade, 20);
      const height = sanitizeAttendanceDetail(athlete.height, 20);
      const weight = sanitizeAttendanceDetail(athlete.weight, 20);
      const position = sanitizeAttendanceDetail(athlete.position, 30);
      const letter = sanitizeAttendanceDetail(athlete.letter, 10);
      return {
        id: athlete.id,
        ...(uid ? { uid } : {}),
        firstName: sanitizeName(athlete.firstName),
        lastName: sanitizeName(athlete.lastName),
        level: normalizeTeam(athlete.level) ?? sheet.team,
        ...(number ? { number } : {}),
        ...(grade ? { grade } : {}),
        ...(height ? { height } : {}),
        ...(weight ? { weight } : {}),
        ...(position ? { position } : {}),
        ...(letter ? { letter } : {}),
      };
    })
    .filter((athlete) => athlete.id && (athlete.firstName || athlete.lastName));

  const cleanRecords = normalizeAttendanceRecords(
    cleanAthletes,
    cleanDates,
    sheet.records
  );
  const sessionState = normalizeAttendanceSessionState(
    cleanDates,
    sheet.sessionsByDate,
    sheet.sessionLocks,
    sheet.lockedDates
  );
  const cleanSessionsByDate = sessionState.sessionsByDate;
  const cleanSessionLocks = sessionState.sessionLocks;
  const cleanLockedDates = sessionState.lockedDates;
  const cleanSessionSelections = normalizeAttendanceSessionSelections(
    cleanAthletes,
    cleanDates,
    cleanSessionsByDate,
    cleanRecords,
    sheet.sessionSelections
  );
  const cleanReviewedDuplicatePairKeys = normalizeAttendanceReviewedDuplicatePairKeys(
    sheet.reviewedDuplicatePairKeys
  );

  const payload = {
    dates: cleanDates,
    athletes: cleanAthletes,
    records: cleanRecords,
    sessionSelections: cleanSessionSelections,
    sessionsByDate: cleanSessionsByDate,
    sessionLocks: cleanSessionLocks,
    lockedDates: cleanLockedDates,
    reviewedDuplicatePairKeys: cleanReviewedDuplicatePairKeys,
    updatedAt: serverTimestamp(),
    // The rules compare these with the stored sheet: a copy loaded in an
    // earlier season, or a build from before seasons existed, is refused.
    seasonId: sheet.seasonId ?? null,
    seasonWriteAt: serverTimestamp(),
  };

  if (database) {
    const ref = attendanceDocRef(database, sheet.team);
    try {
      await setDoc(ref, payload, { merge: true });
      sheetReads.invalidate(sheet.team);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "permission-denied") {
        let storedSeasonId: string | null | undefined;
        try {
          const fresh = await getDoc(ref);
          storedSeasonId = fresh.exists() ? readSheetSeasonId(fresh.data()) : null;
          if (fresh.exists() && storedSeasonId !== (sheet.seasonId ?? null)) {
            // Drop the cached copy too, or it would be offered again offline.
            writeAttendanceLocal(normalizeAttendanceSheet(fresh.data(), sheet.team));
          }
        } catch (_) {
          storedSeasonId = undefined;
        }
        if (storedSeasonId !== undefined && storedSeasonId !== (sheet.seasonId ?? null)) {
          throw new AttendanceSeasonChangedError();
        }
      }
      throw err;
    }
    const statusRef = attendanceStatusDocRef(database, sheet.team);
    await setDoc(
      statusRef,
      {
        dates: cleanDates,
        sessionsByDate: cleanSessionsByDate,
        sessionLocks: cleanSessionLocks,
        lockedDates: cleanLockedDates,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  }

  writeAttendanceLocal({
    team: sheet.team,
    dates: cleanDates,
    athletes: cleanAthletes,
    records: cleanRecords,
    sessionSelections: cleanSessionSelections,
    sessionsByDate: cleanSessionsByDate,
    sessionLocks: cleanSessionLocks,
    lockedDates: cleanLockedDates,
    reviewedDuplicatePairKeys: cleanReviewedDuplicatePairKeys,
    updatedAt: Date.now(),
    seasonId: sheet.seasonId ?? null,
  });
}

export function manualMergeAttendanceAthletes(
  sheet: AttendanceSheet,
  primaryId: string,
  candidateId: string
): AttendanceSheet {
  const primary = sheet.athletes.find((a) => a.id === primaryId);
  const candidate = sheet.athletes.find((a) => a.id === candidateId);
  if (!primary || !candidate || primaryId === candidateId) return sheet;

  const merged = mergeAttendanceAthleteProfile(primary, candidate);
  const candidateRecord = sheet.records[candidateId] ?? {};
  const primaryRecord = sheet.records[primaryId] ?? {};

  const mergedRecord: Record<string, boolean> = {};
  sheet.dates.forEach((date) => {
    mergedRecord[date] = Boolean(primaryRecord[date] || candidateRecord[date]);
  });

  // Primary session wins; candidate fills in dates where primary has no selection
  const candidateSel = sheet.sessionSelections[candidateId] ?? {};
  const primarySel = sheet.sessionSelections[primaryId] ?? {};
  const mergedSel: Record<string, string> = { ...candidateSel, ...primarySel };

  const nextAthletes = sheet.athletes
    .filter((a) => a.id !== candidateId)
    .map((a) => (a.id === primaryId ? merged : a));

  const nextRecords = { ...sheet.records };
  delete nextRecords[candidateId];
  nextRecords[primaryId] = mergedRecord;

  const nextSelections = { ...sheet.sessionSelections };
  delete nextSelections[candidateId];
  nextSelections[primaryId] = mergedSel;

  return {
    ...sheet,
    athletes: nextAthletes,
    records: nextRecords,
    sessionSelections: nextSelections,
  };
}

const buildAttendanceAthleteIdForUid = (uid: string): string =>
  `uid-${uid}`.replace(/[^a-zA-Z0-9_-]/g, "_");

const findAttendanceAthleteForCheckin = (
  sheet: AttendanceSheet,
  team: Team,
  checkin: {
    uid: string;
    athleteId?: string;
    firstName?: string;
    lastName?: string;
  }
): AttendanceAthlete | null => {
  if (checkin.athleteId) {
    const byId = sheet.athletes.find((athlete) => athlete.id === checkin.athleteId);
    if (byId) return byId;
  }
  const byUid = sheet.athletes.find(
    (athlete) => athlete.level === team && athlete.uid === checkin.uid
  );
  if (byUid) return byUid;

  const first = sanitizeName(checkin.firstName ?? "").toLowerCase();
  const last = sanitizeName(checkin.lastName ?? "").toLowerCase();
  if (!first && !last) return null;
  const exactByName = sheet.athletes.find(
    (athlete) =>
      athlete.level === team &&
      sanitizeName(athlete.firstName).toLowerCase() === first &&
      sanitizeName(athlete.lastName).toLowerCase() === last
  );
  if (exactByName) return exactByName;

  return (
    sheet.athletes.find(
      (athlete) =>
        athlete.level === team &&
        areAttendanceNamesEquivalent(
          athlete.firstName,
          athlete.lastName,
          checkin.firstName ?? "",
          checkin.lastName ?? ""
        )
    ) ?? null
  );
};

const ensureAttendanceRowsForDates = (
  records: Record<string, Record<string, boolean>>,
  athletes: AttendanceAthlete[],
  dates: string[]
): Record<string, Record<string, boolean>> => {
  const nextRecords: Record<string, Record<string, boolean>> = { ...records };
  athletes.forEach((athlete) => {
    const row = { ...(nextRecords[athlete.id] ?? {}) };
    dates.forEach((date) => {
      if (!(date in row)) {
        row[date] = false;
      }
    });
    nextRecords[athlete.id] = row;
  });
  return nextRecords;
};

export async function loadAttendanceTeamStatus(team: Team): Promise<AttendanceTeamStatus> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    const local = readAttendanceLocal(team);
    return normalizeAttendanceTeamStatus(
      {
        dates: local?.dates ?? [],
        sessionsByDate: local?.sessionsByDate ?? {},
        sessionLocks: local?.sessionLocks ?? {},
        lockedDates: local?.lockedDates ?? {},
        updatedAt: local?.updatedAt,
      },
      team
    );
  }
  try {
    const snap = await getDoc(attendanceStatusDocRef(database, team));
    if (snap.exists()) {
      return normalizeAttendanceTeamStatus(snap.data(), team);
    }
  } catch (err) {
    console.warn(`loadAttendanceTeamStatus failed for ${team}`, err);
  }
  const local = readAttendanceLocal(team);
  return normalizeAttendanceTeamStatus(
    {
      dates: local?.dates ?? [],
      sessionsByDate: local?.sessionsByDate ?? {},
      sessionLocks: local?.sessionLocks ?? {},
      lockedDates: local?.lockedDates ?? {},
      updatedAt: local?.updatedAt,
    },
    team
  );
}

export async function loadAthleteAttendanceCheckin(
  team: Team,
  date: string,
  uid: string
): Promise<AttendanceCheckin | null> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return null;
  try {
    const snap = await getDoc(attendanceCheckinDocRef(database, team, date, uid));
    if (!snap.exists()) return null;
    return normalizeAttendanceCheckin(snap.data(), snap.id);
  } catch (err) {
    console.warn(`loadAthleteAttendanceCheckin failed for ${team} ${date}`, err);
    return null;
  }
}

export async function listAttendanceCheckinsForDate(
  team: Team,
  date: string
): Promise<AttendanceCheckin[]> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return [];
  try {
    const snap = await getDocs(
      query(
        collection(database, ATTENDANCE_CHECKINS_COLLECTION),
        where("dayKey", "==", buildAttendanceDayKey(team, date)),
        limit(600)
      )
    );
    return snap.docs
      .map((docSnap) => normalizeAttendanceCheckin(docSnap.data(), docSnap.id))
      .filter((row): row is AttendanceCheckin => row !== null)
      .sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0));
  } catch (err) {
    console.warn(`listAttendanceCheckinsForDate failed for ${team} ${date}`, err);
    return [];
  }
}

export function subscribeAttendanceCheckinsForDate(
  team: Team,
  date: string,
  listener: (rows: AttendanceCheckin[]) => void,
  onError?: (error: unknown) => void
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;
  const cleanDate = date.trim();
  if (!database || !cleanDate) {
    listener([]);
    return () => {};
  }

  try {
    const q = query(
      collection(database, ATTENDANCE_CHECKINS_COLLECTION),
      where("dayKey", "==", buildAttendanceDayKey(team, cleanDate)),
      limit(600)
    );
    return onSnapshot(
      q,
      (snapshot) => {
        const rows = snapshot.docs
          .map((docSnap) => normalizeAttendanceCheckin(docSnap.data(), docSnap.id))
          .filter((row): row is AttendanceCheckin => row !== null)
          .sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0));
        listener(rows);
      },
      (error) => {
        console.warn(`subscribeAttendanceCheckinsForDate failed for ${team} ${cleanDate}`, error);
        if (onError) {
          onError(error);
        } else {
          listener([]);
        }
      }
    );
  } catch (err) {
    console.warn(`subscribeAttendanceCheckinsForDate setup failed for ${team} ${cleanDate}`, err);
    if (onError) {
      onError(err);
    } else {
      listener([]);
    }
    return () => {};
  }
}

export async function submitAthleteAttendanceCheckin(options: {
  team: Team;
  uid: string;
  firstName?: string;
  lastName?: string;
  date?: string;
}): Promise<AttendanceCheckin> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    throw new Error("Firebase is required for attendance check-in.");
  }
  const team = options.team;
  const requestedUid = options.uid.trim();
  const authUid = handles?.auth?.currentUser?.uid?.trim() ?? "";
  const uid = authUid || requestedUid;
  if (requestedUid && authUid && requestedUid !== authUid) {
    console.warn("submitAthleteAttendanceCheckin uid mismatch; using auth uid", {
      requestedUid,
      authUid,
      team,
    });
  }
  const firstName = sanitizeName(options.firstName ?? "");
  const lastName = sanitizeName(options.lastName ?? "");
  const date = (options.date ?? formatLocalDateInput(new Date())).trim();
  if (!uid) {
    throw new Error("Missing athlete UID for attendance check-in.");
  }
  if (!date) {
    throw new Error("Missing attendance check-in date.");
  }

  const checkin = await runTransaction(database, async (tx) => {
    const statusRef = attendanceStatusDocRef(database, team);
    const checkinRef = attendanceCheckinDocRef(database, team, date, uid);
    const statusSnap = await tx.get(statusRef);
    const status = normalizeAttendanceTeamStatus(statusSnap.data(), team);
    if (!status.dates.includes(date)) {
      throw new Error("attendance/checkin-closed");
    }

    const existingSnap = await tx.get(checkinRef);
    if (existingSnap.exists()) {
      const existing = normalizeAttendanceCheckin(existingSnap.data(), checkinRef.id);
      if (existing) return existing;
      throw new Error("attendance/checkin-invalid");
    }

    const sessionsForDate = status.sessionsByDate[date] ?? [];
    const sessionLocksForDate = status.sessionLocks[date] ?? {};
    const targetSession = resolveFirstUnlockedAttendanceSession(
      sessionsForDate,
      sessionLocksForDate
    );
    if (!targetSession || status.lockedDates[date]) {
      throw new Error("attendance/date-locked");
    }

    const now = Date.now();
    const created: AttendanceCheckin = {
      id: checkinRef.id,
      team,
      date,
      dayKey: buildAttendanceDayKey(team, date),
      sessionKey: targetSession.key,
      sessionLabel: targetSession.label,
      uid,
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      status: "pending",
      submittedAt: now,
    };

    tx.set(checkinRef, {
      team,
      date,
      dayKey: created.dayKey,
      sessionKey: targetSession.key,
      sessionLabel: targetSession.label,
      uid,
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      status: "pending",
      submittedAt: serverTimestamp(),
    });
    return created;
  });

  return checkin;
}

export async function updateAttendanceCheckinStatus(options: {
  team: Team;
  date: string;
  uid: string;
  status: "approved" | "rejected";
  reviewedByName?: string;
  athleteId?: string;
  firstName?: string;
  lastName?: string;
  sessionKey?: string;
  sessionLabel?: string;
}): Promise<boolean> {
  const handles = resolveHandles();
  const database = handles?.db;
  const reviewerUid = handles?.auth?.currentUser?.uid ?? undefined;
  if (!database) return false;

  const team = options.team;
  const date = options.date.trim();
  const uid = options.uid.trim();
  const status = options.status;
  const reviewedByName = sanitizeName(options.reviewedByName ?? "");
  const athleteId =
    typeof options.athleteId === "string" && options.athleteId.trim()
      ? options.athleteId.trim()
      : undefined;
  const firstName = sanitizeName(options.firstName ?? "");
  const lastName = sanitizeName(options.lastName ?? "");
  let sessionKey = sanitizeAttendanceSessionKey(options.sessionKey);
  let sessionLabel = sanitizeAttendanceDetail(options.sessionLabel, 60);
  if (!date || !uid) return false;

  const checkinRef = attendanceCheckinDocRef(database, team, date, uid);
  const checkinSnap = await getDoc(checkinRef);
  if (!checkinSnap.exists()) {
    try {
      const status = await loadAttendanceTeamStatus(team);
      const sessionsForDate = status.sessionsByDate[date] ?? [];
      const sessionLocksForDate = status.sessionLocks[date] ?? {};
      const fallbackSession = sessionKey
        ? sessionsForDate.find((session) => session.key === sessionKey)
        : resolveFirstUnlockedAttendanceSession(sessionsForDate, sessionLocksForDate) ??
          sessionsForDate[0];
      if (fallbackSession) {
        sessionKey = fallbackSession.key;
        if (!sessionLabel) {
          sessionLabel = fallbackSession.label;
        }
      }
    } catch (_) {
      // ignore status lookup failures
    }
  } else if (!sessionKey || !sessionLabel) {
    const existing = normalizeAttendanceCheckin(checkinSnap.data(), checkinRef.id);
    if (existing) {
      if (!sessionKey) {
        sessionKey = existing.sessionKey;
      }
      if (!sessionLabel) {
        sessionLabel = existing.sessionLabel;
      }
    }
  }

  const createPayload = !checkinSnap.exists()
    ? {
        team,
        date,
        dayKey: buildAttendanceDayKey(team, date),
        ...(sessionKey ? { sessionKey } : {}),
        ...(sessionLabel ? { sessionLabel } : {}),
        uid,
        ...(athleteId ? { athleteId } : {}),
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
        submittedAt: serverTimestamp(),
      }
    : {};

  await setDoc(
    checkinRef,
    {
      ...createPayload,
      status,
      reviewedAt: serverTimestamp(),
      ...(reviewerUid ? { reviewedBy: reviewerUid } : {}),
      ...(reviewedByName ? { reviewedByName } : {}),
      ...(athleteId ? { athleteId } : {}),
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(sessionLabel ? { sessionLabel } : {}),
    },
    { merge: true }
  );
  return true;
}

export async function reviewAttendanceCheckin(options: {
  team: Team;
  date: string;
  uid: string;
  status: "approved" | "rejected";
  reviewedByName?: string;
  expectedSeasonId?: string | null;
}): Promise<void> {
  const handles = resolveHandles();
  const database = handles?.db;
  const reviewerUid = handles?.auth?.currentUser?.uid ?? undefined;
  if (!database) {
    throw new Error("Firebase is required to review attendance check-ins.");
  }

  const team = options.team;
  const date = options.date.trim();
  const uid = options.uid.trim();
  const reviewedByName = sanitizeName(options.reviewedByName ?? "");
  const status = options.status;
  if (!date || !uid) {
    throw new Error("Missing check-in review target.");
  }

  await runTransaction(database, async (tx) => {
    const attendanceRef = attendanceDocRef(database, team);
    const statusRef = attendanceStatusDocRef(database, team);
    const checkinRef = attendanceCheckinDocRef(database, team, date, uid);

    const checkinSnap = await tx.get(checkinRef);
    if (!checkinSnap.exists()) {
      throw new Error("attendance/checkin-not-found");
    }
    const checkin = normalizeAttendanceCheckin(checkinSnap.data(), checkinRef.id);
    if (!checkin) {
      throw new Error("attendance/checkin-invalid");
    }

    const attendanceSnap = await tx.get(attendanceRef);
    const statusSnap = await tx.get(statusRef);
    assertAttendanceSeason(attendanceSnap, options);
    const baseSheet = attendanceSnap.exists()
      ? normalizeAttendanceSheet(attendanceSnap.data(), team)
      : defaultAttendanceSheet(team);
    const baseStatus = statusSnap.exists()
      ? normalizeAttendanceTeamStatus(statusSnap.data(), team)
      : normalizeAttendanceTeamStatus(
          {
            dates: baseSheet.dates,
            sessionsByDate: baseSheet.sessionsByDate,
            sessionLocks: baseSheet.sessionLocks,
            lockedDates: baseSheet.lockedDates,
          },
          team
        );

    const nextDates = baseSheet.dates.includes(date)
      ? [...baseSheet.dates]
      : [...baseSheet.dates, date].sort((a, b) => a.localeCompare(b));

    const seedDates = baseSheet.dates.length > 0 ? baseSheet.dates : baseStatus.dates;
    const sourceSessionsByDate =
      seedDates.length > 0 ? baseSheet.sessionsByDate : baseStatus.sessionsByDate;
    const sourceSessionLocks =
      seedDates.length > 0 ? baseSheet.sessionLocks : baseStatus.sessionLocks;
    const sourceLockedDates =
      seedDates.length > 0 ? baseSheet.lockedDates : baseStatus.lockedDates;

    const nextSessionState = normalizeAttendanceSessionState(
      nextDates,
      sourceSessionsByDate,
      sourceSessionLocks,
      sourceLockedDates
    );
    const nextSessionsByDate = nextSessionState.sessionsByDate;
    const nextSessionLocks = nextSessionState.sessionLocks;
    const nextLockedDates = nextSessionState.lockedDates;

    const checkinSessionsForDate = nextSessionsByDate[date] ?? [];
    const nextCheckinSessionKey =
      checkin.sessionKey &&
      checkinSessionsForDate.some((session) => session.key === checkin.sessionKey)
        ? checkin.sessionKey
        : checkinSessionsForDate[0]?.key;
    let nextCheckinSessionLabel = nextCheckinSessionKey
      ? checkinSessionsForDate.find((session) => session.key === nextCheckinSessionKey)?.label
      : undefined;
    if (!nextCheckinSessionLabel && checkin.sessionLabel) {
      nextCheckinSessionLabel = checkin.sessionLabel;
    }

    const nextAthletes = [...baseSheet.athletes];
    let nextRecords = ensureAttendanceRowsForDates(baseSheet.records, nextAthletes, nextDates);

    let matchedAthlete = findAttendanceAthleteForCheckin(baseSheet, team, {
      uid: checkin.uid,
      athleteId: checkin.athleteId,
      firstName: checkin.firstName,
      lastName: checkin.lastName,
    });

    if (!matchedAthlete && status === "approved") {
      const firstName = sanitizeName(checkin.firstName ?? "");
      const lastName = sanitizeName(checkin.lastName ?? "");
      matchedAthlete = {
        id: buildAttendanceAthleteIdForUid(checkin.uid),
        uid: checkin.uid,
        firstName: firstName || "Athlete",
        lastName,
        level: team,
      };
      nextAthletes.push(matchedAthlete);
      nextRecords = ensureAttendanceRowsForDates(nextRecords, nextAthletes, nextDates);
    }

    if (matchedAthlete) {
      const athleteIndex = nextAthletes.findIndex((row) => row.id === matchedAthlete!.id);
      if (athleteIndex >= 0) {
        const athleteRow = nextAthletes[athleteIndex];
        if (!athleteRow.uid) {
          nextAthletes[athleteIndex] = {
            ...athleteRow,
            uid: checkin.uid,
          };
        }
      }
      const row = { ...(nextRecords[matchedAthlete.id] ?? {}) };
      nextDates.forEach((value) => {
        if (!(value in row)) row[value] = false;
      });
      row[date] = status === "approved";
      nextRecords[matchedAthlete.id] = row;
    }

    const nextSessionSelections = normalizeAttendanceSessionSelections(
      nextAthletes,
      nextDates,
      nextSessionsByDate,
      nextRecords,
      baseSheet.sessionSelections
    );
    if (matchedAthlete) {
      const selectionRow = { ...(nextSessionSelections[matchedAthlete.id] ?? {}) };
      if (status === "approved" && nextCheckinSessionKey) {
        selectionRow[date] = nextCheckinSessionKey;
      } else {
        delete selectionRow[date];
      }
      if (Object.keys(selectionRow).length > 0) {
        nextSessionSelections[matchedAthlete.id] = selectionRow;
      } else {
        delete nextSessionSelections[matchedAthlete.id];
      }
    }

    tx.set(
      attendanceRef,
      {
        dates: nextDates,
        athletes: nextAthletes,
        records: nextRecords,
        sessionSelections: nextSessionSelections,
        sessionsByDate: nextSessionsByDate,
        sessionLocks: nextSessionLocks,
        lockedDates: nextLockedDates,
        updatedAt: serverTimestamp(),
        seasonWriteAt: serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      statusRef,
      {
        dates: nextDates,
        sessionsByDate: nextSessionsByDate,
        sessionLocks: nextSessionLocks,
        lockedDates: nextLockedDates,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      checkinRef,
      {
        status,
        reviewedAt: serverTimestamp(),
        ...(reviewerUid ? { reviewedBy: reviewerUid } : {}),
        ...(reviewedByName ? { reviewedByName } : {}),
        ...(matchedAthlete ? { athleteId: matchedAthlete.id } : {}),
        ...(nextCheckinSessionKey ? { sessionKey: nextCheckinSessionKey } : {}),
        ...(nextCheckinSessionLabel ? { sessionLabel: nextCheckinSessionLabel } : {}),
      },
      { merge: true }
    );
  });
}

/**
 * Self-check-in for non-football athletes (basketball, etc.).
 * Directly adds today as a lift date and marks the athlete present in the
 * attendance sheet — no coach approval step required.
 * Returns "checked-in" on success or "already-present" if already marked.
 */
export async function selfCheckInToAttendanceSheet(options: {
  team: Team;
  uid: string;
  firstName?: string;
  lastName?: string;
  date?: string;
}): Promise<"checked-in" | "already-present"> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    throw new Error("Firebase is required for attendance check-in.");
  }

  const today = (options.date ?? formatLocalDateInput(new Date())).trim();
  const uid = options.uid.trim();
  const firstName = sanitizeName(options.firstName ?? "");
  const lastName = sanitizeName(options.lastName ?? "");
  const team = options.team;

  const sheet = await loadAttendanceSheet(team);

  // Find existing athlete entry by uid or matching name
  const athlete = sheet.athletes.find(
    (a) => (a.uid && a.uid === uid) ||
    (firstName && lastName &&
      sanitizeName(a.firstName).toLowerCase() === firstName.toLowerCase() &&
      sanitizeName(a.lastName).toLowerCase() === lastName.toLowerCase())
  ) ?? null;

  const athleteId = athlete?.id ?? `uid-${uid}`.replace(/[^a-zA-Z0-9_-]/g, "_");

  // Return early if already present
  if (athlete && sheet.records[athleteId]?.[today] === true) {
    return "already-present";
  }

  // Build updated sheet
  const nextDates = sheet.dates.includes(today) ? sheet.dates : [...sheet.dates, today].sort();

  let nextAthletes = sheet.athletes;
  if (!athlete) {
    const newAthlete: AttendanceAthlete = {
      id: athleteId,
      uid,
      firstName,
      lastName,
      level: team,
    };
    nextAthletes = [...sheet.athletes, newAthlete];
  } else if (!athlete.uid) {
    // Backfill uid if missing
    nextAthletes = sheet.athletes.map((a) =>
      a.id === athleteId ? { ...a, uid } : a
    );
  }

  const nextRecords: Record<string, Record<string, boolean>> = { ...sheet.records };
  nextRecords[athleteId] = { ...(nextRecords[athleteId] ?? {}), [today]: true };

  await saveAttendanceSheet(
    { ...sheet, dates: nextDates, athletes: nextAthletes, records: nextRecords },
    { requireRemote: true }
  );

  return "checked-in";
}

export async function setAttendanceDateLocked(
  team: Team,
  date: string,
  locked: boolean,
  reviewedByName?: string,
  guard?: AttendanceSeasonGuard
): Promise<{ autoApprovedPending: number }> {
  const handles = resolveHandles();
  const database = handles?.db;
  const reviewerUid = handles?.auth?.currentUser?.uid ?? undefined;
  const cleanReviewedByName = sanitizeName(reviewedByName ?? "");
  if (!database) {
    throw new Error("Firebase is required to lock attendance dates.");
  }
  const targetDate = date.trim();
  if (!targetDate) {
    throw new Error("Missing attendance date.");
  }

  const pendingToApprove = locked
    ? (await listAttendanceCheckinsForDate(team, targetDate)).filter(
        (row) => row.status === "pending"
      )
    : [];

  await runTransaction(database, async (tx) => {
    const attendanceRef = attendanceDocRef(database, team);
    const statusRef = attendanceStatusDocRef(database, team);
    const attendanceSnap = await tx.get(attendanceRef);
    const statusSnap = await tx.get(statusRef);
    assertAttendanceSeason(attendanceSnap, guard);

    const baseSheet = attendanceSnap.exists()
      ? normalizeAttendanceSheet(attendanceSnap.data(), team)
      : defaultAttendanceSheet(team);
    const baseStatus = statusSnap.exists()
      ? normalizeAttendanceTeamStatus(statusSnap.data(), team)
      : normalizeAttendanceTeamStatus(
          {
            dates: baseSheet.dates,
            sessionsByDate: baseSheet.sessionsByDate,
            sessionLocks: baseSheet.sessionLocks,
            lockedDates: baseSheet.lockedDates,
          },
          team
        );
    const dates = baseSheet.dates.length > 0 ? baseSheet.dates : baseStatus.dates;
    if (!dates.includes(targetDate)) {
      throw new Error("attendance/date-not-found");
    }
    const sourceSessionsByDate =
      baseSheet.dates.length > 0 ? baseSheet.sessionsByDate : baseStatus.sessionsByDate;
    const sourceSessionLocks =
      baseSheet.dates.length > 0 ? baseSheet.sessionLocks : baseStatus.sessionLocks;
    const sourceLockedDates =
      baseSheet.dates.length > 0 ? baseSheet.lockedDates : baseStatus.lockedDates;
    const sessionState = normalizeAttendanceSessionState(
      dates,
      sourceSessionsByDate,
      sourceSessionLocks,
      sourceLockedDates
    );
    const sessionsByDate = sessionState.sessionsByDate;
    const sessionLocks: AttendanceSessionLocksByDate = {
      ...sessionState.sessionLocks,
      [targetDate]: { ...(sessionState.sessionLocks[targetDate] ?? {}) },
    };
    (sessionsByDate[targetDate] ?? []).forEach((session) => {
      sessionLocks[targetDate][session.key] = locked;
    });
    const lockedDates = deriveAttendanceLockedDatesFromSessionLocks(
      dates,
      sessionsByDate,
      sessionLocks,
      { ...sessionState.lockedDates, [targetDate]: locked }
    );
    const sessionsForTargetDate = sessionsByDate[targetDate] ?? [];
    const nextAthletes = [...baseSheet.athletes];
    let nextRecords = ensureAttendanceRowsForDates(baseSheet.records, nextAthletes, dates);
    const autoApprovedSessionAssignments: Array<{
      athleteId: string;
      sessionKey?: string;
    }> = [];

    if (locked && pendingToApprove.length > 0) {
      pendingToApprove.forEach((checkin) => {
        let matchedAthlete = findAttendanceAthleteForCheckin(baseSheet, team, {
          uid: checkin.uid,
          athleteId: checkin.athleteId,
          firstName: checkin.firstName,
          lastName: checkin.lastName,
        });
        if (!matchedAthlete) {
          const generatedId = buildAttendanceAthleteIdForUid(checkin.uid);
          const byGeneratedId =
            nextAthletes.find((athlete) => athlete.id === generatedId) ?? null;
          if (byGeneratedId) {
            matchedAthlete = byGeneratedId;
          } else {
            const firstName = sanitizeName(checkin.firstName ?? "");
            const lastName = sanitizeName(checkin.lastName ?? "");
            matchedAthlete = {
              id: generatedId,
              uid: checkin.uid,
              firstName: firstName || "Athlete",
              lastName,
              level: team,
            };
            nextAthletes.push(matchedAthlete);
            nextRecords = ensureAttendanceRowsForDates(nextRecords, nextAthletes, dates);
          }
        }

        if (matchedAthlete) {
          const athleteIndex = nextAthletes.findIndex(
            (athlete) => athlete.id === matchedAthlete!.id
          );
          if (athleteIndex >= 0 && !nextAthletes[athleteIndex].uid) {
            nextAthletes[athleteIndex] = {
              ...nextAthletes[athleteIndex],
              uid: checkin.uid,
            };
          }

          const row = { ...(nextRecords[matchedAthlete.id] ?? {}) };
          dates.forEach((value) => {
            if (!(value in row)) row[value] = false;
          });
          row[targetDate] = true;
          nextRecords[matchedAthlete.id] = row;
          const resolvedSessionKey =
            checkin.sessionKey &&
            sessionsForTargetDate.some((session) => session.key === checkin.sessionKey)
              ? checkin.sessionKey
              : sessionsForTargetDate[0]?.key;
          autoApprovedSessionAssignments.push({
            athleteId: matchedAthlete.id,
            sessionKey: resolvedSessionKey,
          });
        }

        const checkinRef = attendanceCheckinDocRef(database, team, targetDate, checkin.uid);
        tx.set(
          checkinRef,
          {
            status: "approved",
            reviewedAt: serverTimestamp(),
            ...(reviewerUid ? { reviewedBy: reviewerUid } : {}),
            ...(cleanReviewedByName ? { reviewedByName: cleanReviewedByName } : {}),
            ...(matchedAthlete ? { athleteId: matchedAthlete.id } : {}),
          },
          { merge: true }
        );
      });
    }

    const nextSessionSelections = normalizeAttendanceSessionSelections(
      nextAthletes,
      dates,
      sessionsByDate,
      nextRecords,
      baseSheet.sessionSelections
    );
    autoApprovedSessionAssignments.forEach(({ athleteId, sessionKey }) => {
      const row = { ...(nextSessionSelections[athleteId] ?? {}) };
      if (sessionKey) {
        row[targetDate] = sessionKey;
      } else {
        delete row[targetDate];
      }
      if (Object.keys(row).length > 0) {
        nextSessionSelections[athleteId] = row;
      } else {
        delete nextSessionSelections[athleteId];
      }
    });

    tx.set(
      attendanceRef,
      {
        dates,
        athletes: nextAthletes,
        records: nextRecords,
        sessionSelections: nextSessionSelections,
        sessionsByDate,
        sessionLocks,
        lockedDates,
        updatedAt: serverTimestamp(),
        seasonWriteAt: serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      statusRef,
      {
        dates,
        sessionsByDate,
        sessionLocks,
        lockedDates,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  });

  return { autoApprovedPending: pendingToApprove.length };
}

export async function setAttendanceSessionLocked(
  team: Team,
  date: string,
  sessionKey: string,
  locked: boolean,
  guard?: AttendanceSeasonGuard
): Promise<void> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    throw new Error("Firebase is required to lock attendance sessions.");
  }
  const targetDate = date.trim();
  const targetSessionKey = sanitizeAttendanceSessionKey(sessionKey);
  if (!targetDate) {
    throw new Error("Missing attendance date.");
  }
  if (!targetSessionKey) {
    throw new Error("Missing attendance session.");
  }

  if (locked) {
    const existing = await listAttendanceCheckinsForDate(team, targetDate);
    if (
      existing.some(
        (row) =>
          row.status === "pending" &&
          (!row.sessionKey || row.sessionKey === targetSessionKey)
      )
    ) {
      throw new Error("attendance/pending-checkins");
    }
  }

  await runTransaction(database, async (tx) => {
    const attendanceRef = attendanceDocRef(database, team);
    const statusRef = attendanceStatusDocRef(database, team);
    const attendanceSnap = await tx.get(attendanceRef);
    const statusSnap = await tx.get(statusRef);
    assertAttendanceSeason(attendanceSnap, guard);

    const baseSheet = attendanceSnap.exists()
      ? normalizeAttendanceSheet(attendanceSnap.data(), team)
      : defaultAttendanceSheet(team);
    const baseStatus = statusSnap.exists()
      ? normalizeAttendanceTeamStatus(statusSnap.data(), team)
      : normalizeAttendanceTeamStatus(
          {
            dates: baseSheet.dates,
            sessionsByDate: baseSheet.sessionsByDate,
            sessionLocks: baseSheet.sessionLocks,
            lockedDates: baseSheet.lockedDates,
          },
          team
        );

    const dates = baseSheet.dates.length > 0 ? baseSheet.dates : baseStatus.dates;
    if (!dates.includes(targetDate)) {
      throw new Error("attendance/date-not-found");
    }

    const sourceSessionsByDate =
      baseSheet.dates.length > 0 ? baseSheet.sessionsByDate : baseStatus.sessionsByDate;
    const sourceSessionLocks =
      baseSheet.dates.length > 0 ? baseSheet.sessionLocks : baseStatus.sessionLocks;
    const sourceLockedDates =
      baseSheet.dates.length > 0 ? baseSheet.lockedDates : baseStatus.lockedDates;
    const sessionState = normalizeAttendanceSessionState(
      dates,
      sourceSessionsByDate,
      sourceSessionLocks,
      sourceLockedDates
    );
    const sessionsByDate = sessionState.sessionsByDate;
    const sessionsForDate = sessionsByDate[targetDate] ?? [];
    if (!sessionsForDate.some((session) => session.key === targetSessionKey)) {
      throw new Error("attendance/session-not-found");
    }

    const sessionLocks: AttendanceSessionLocksByDate = {
      ...sessionState.sessionLocks,
      [targetDate]: {
        ...(sessionState.sessionLocks[targetDate] ?? {}),
        [targetSessionKey]: locked,
      },
    };
    const lockedDates = deriveAttendanceLockedDatesFromSessionLocks(
      dates,
      sessionsByDate,
      sessionLocks,
      sessionState.lockedDates
    );

    tx.set(
      attendanceRef,
      {
        dates,
        sessionsByDate,
        sessionLocks,
        lockedDates,
        updatedAt: serverTimestamp(),
        seasonWriteAt: serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      statusRef,
      {
        dates,
        sessionsByDate,
        sessionLocks,
        lockedDates,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  });
}
