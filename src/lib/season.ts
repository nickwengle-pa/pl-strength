// Seasons: starting a new season for one team, resuming a start that was
// interrupted, and undoing the latest one.
//
// What a start does, and nothing more:
//   1. copies the team's attendance sheet into seasonArchives (kept forever),
//   2. replaces the sheet with a fresh one for the people who are staying,
//   3. records the season in config/seasons,
//   4. hides the people who graduated or left (profile.inactiveTeams.<team>),
//   5. for junior-high athletes moving up: adds their row to the varsity
//      sheet and re-labels their lifts so their history follows them.
//
// It never touches training maxes, weeks or cycles, and it deletes nothing.
//
// Everything here takes the Firestore handle as an argument and imports
// nothing from the app at runtime, so the same file runs in the browser and in
// the emulator tests.
import {
  FieldPath,
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
} from "firebase/firestore";
import type { Team } from "./db";

type Raw = Record<string, any>;

// ---- Types ----

export type PastSeason = {
  seasonId: string | null;
  label: string;
  startDate: string | null;
  endDate: string | null;
  archiveId: string | null;
};

export type SeasonEntry = {
  seasonId: string;
  label: string;
  /** First day of the season, "YYYY-MM-DD". */
  startDate: string;
  /** Local midnight of startDate on the device that started the season. */
  startMs: number;
  rolloverId: string;
  startedAtMs: number;
  /** Set while a start is still running; cleared when it finishes. */
  activeRollover?: string | null;
  /** Set while an undo is still running; cleared when it finishes. */
  activeUndo?: string | null;
  previous: PastSeason[];
};

export type SeasonsConfig = { teams: Partial<Record<Team, SeasonEntry>> };

export type LeavingChoice = "graduated" | "left" | "moveUp";

export type LeavingAthlete = {
  uid?: string;
  /** Rows on the team's sheet that belong to this person. */
  rowIds: string[];
  name: string;
  choice: LeavingChoice;
};

export type SeasonPlan = {
  team: Team;
  rolloverId: string;
  /** Name of the season being started, e.g. "2027". */
  label: string;
  startDate: string;
  startMs: number;
  /** Name for the season being closed, e.g. "2026". */
  closingLabel: string;
  today: string;
  nowMs: number;
  /** uid of the admin pressing Start. */
  startedBy: string;
  /** Add one to every grade from 6 to 11 on the new sheet. */
  bumpGrades: boolean;
  /** Team that "moveUp" athletes go to. */
  moveUpTarget?: Team | null;
  leaving: LeavingAthlete[];
};

export type RolloverStatus = "running" | "done" | "undoing" | "undone" | "failed";

export type SheetCounts = {
  rowsBefore: number;
  rowsKept: number;
  datesArchived: number;
  datesCarried: number;
  marksArchived: number;
  graduated: number;
  left: number;
  movedUp: number;
};

export type RolloverJournal = {
  id: string;
  team: Team;
  status: RolloverStatus;
  plan: SeasonPlan;
  steps: {
    sheet?: boolean;
    targetSheet?: boolean;
    profiles?: boolean;
    sheetRestored?: boolean;
  };
  before?: {
    configEntry: SeasonEntry | null;
    sheetSeasonId: string | null;
    hadArchive: boolean;
  };
  counts?: SheetCounts;
  moveRows?: Raw[];
  targetRowsAdded?: string[];
  missingProfiles?: string[];
  error?: string;
};

export type SeasonProgress = {
  step: "journal" | "sheet" | "targetSheet" | "profiles" | "finish";
  done?: number;
  total?: number;
};

export type SeasonErrorCode =
  | "season/not-allowed"
  | "season/another-running"
  | "season/start-not-after-current"
  | "season/start-target-first"
  | "season/not-found"
  | "season/not-latest"
  | "season/undo-other-first"
  | "season/already-undone"
  | "season/invalid-plan";

const SEASON_MESSAGES: Record<SeasonErrorCode, string> = {
  "season/not-allowed":
    "This device is not allowed to start a season. Sign in with the admin code. If you did, the database rules for seasons have not been published yet.",
  "season/another-running":
    "Another season start is still running for this team. Resume it or undo it first.",
  "season/start-not-after-current":
    "The new season has to start after the first day of the current one.",
  "season/start-target-first": "Start the varsity team's season before its junior high.",
  "season/not-found": "That season start could not be found.",
  "season/not-latest": "Only the most recent season start for a team can be undone.",
  "season/undo-other-first":
    "Another team in this sport was started after this one. Undo that one first.",
  "season/already-undone": "This season start was already undone.",
  "season/invalid-plan": "The season details are incomplete.",
};

export class SeasonError extends Error {
  code: SeasonErrorCode;
  detail?: string;
  constructor(code: SeasonErrorCode, detail?: string) {
    super(detail ? `${SEASON_MESSAGES[code]} (${detail})` : SEASON_MESSAGES[code]);
    this.name = "SeasonError";
    this.code = code;
    this.detail = detail;
  }
}

export const isSeasonError = (err: unknown): err is SeasonError =>
  typeof (err as { code?: unknown } | null)?.code === "string" &&
  String((err as { code: string }).code).startsWith("season/");

// ---- Dates and suggestions (pure) ----

export const isIsoDate = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

const pad2 = (value: number): string => String(value).padStart(2, "0");

export const localIsoDate = (date: Date): string =>
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

/** Local midnight at the start of a "YYYY-MM-DD" day, in milliseconds. */
export const localMidnightMs = (iso: string): number => {
  const [y, m, d] = iso.split("-").map((part) => Number(part));
  return new Date(y, m - 1, d).getTime();
};

type SportName = "football" | "basketball";

// Months a sport is being played. A team in these months is mid-season.
const PLAYING_MONTHS: Record<SportName, number[]> = {
  football: [8, 9, 10, 11],
  basketball: [11, 12, 1, 2, 3],
};

const monthOf = (iso: string): number => Number(iso.slice(5, 7));
const yearOf = (iso: string): number => Number(iso.slice(0, 4));

export const isMidSeason = (sport: SportName, today: string): boolean =>
  PLAYING_MONTHS[sport].includes(monthOf(today));

/**
 * Football out of season starts today. A team that is playing right now starts
 * on the first day of its playing months, so the lifts and attendance already
 * logged this season count toward it.
 */
export const suggestStartDate = (sport: SportName, today: string): string => {
  if (!isMidSeason(sport, today)) return today;
  const first = PLAYING_MONTHS[sport][0];
  const year = monthOf(today) >= first ? yearOf(today) : yearOf(today) - 1;
  return `${year}-${pad2(first)}-01`;
};

/** "2027" for football, "2026-27" for basketball. */
export const suggestSeasonLabel = (sport: SportName, today: string): string => {
  const year = yearOf(today);
  const month = monthOf(today);
  if (sport === "football") return String(month === 12 ? year + 1 : year);
  const first = month >= 7 ? year : year - 1;
  return `${first}-${pad2((first + 1) % 100)}`;
};

/** Name for the season being closed: the one before the suggested new one. */
export const suggestClosingLabel = (sport: SportName, today: string): string => {
  const next = suggestSeasonLabel(sport, today);
  if (sport === "football") return String(Number(next) - 1);
  const first = Number(next.slice(0, 4)) - 1;
  return `${first}-${pad2((first + 1) % 100)}`;
};

/** Grades 6 to 11 go up by one. Anything else (blank, 12, "Fr") is left alone. */
export const bumpGrade = (grade: unknown): unknown => {
  const text = typeof grade === "number" ? String(grade) : grade;
  if (typeof text !== "string" || !/^\s*\d{1,2}\s*$/.test(text)) return grade;
  const value = Number(text.trim());
  if (value < 6 || value > 11) return grade;
  return String(value + 1);
};

export const newRolloverId = (team: Team, nowMs: number): string =>
  `${team}__${nowMs.toString(36)}`;

// ---- config/seasons ----

const configRef = (db: Firestore) => doc(db, "config", "seasons");
const journalRef = (db: Firestore, id: string) => doc(db, "seasonRollovers", id);
const archiveRef = (db: Firestore, id: string) => doc(db, "seasonArchives", id);
const sheetRef = (db: Firestore, team: Team) => doc(db, "attendance", team);
const statusRef = (db: Firestore, team: Team) => doc(db, "attendanceStatus", team);
const profileRef = (db: Firestore, uid: string) =>
  doc(db, "athletes", uid, "profile", "main");

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

const parsePastSeason = (value: unknown): PastSeason | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Raw;
  return {
    seasonId: text(raw.seasonId),
    label: text(raw.label) ?? "Earlier season",
    startDate: isIsoDate(raw.startDate) ? raw.startDate : null,
    endDate: isIsoDate(raw.endDate) ? raw.endDate : null,
    archiveId: text(raw.archiveId),
  };
};

export const parseSeasonEntry = (value: unknown): SeasonEntry | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Raw;
  const seasonId = text(raw.seasonId);
  if (!seasonId || !isIsoDate(raw.startDate)) return null;
  const startMs =
    typeof raw.startMs === "number" && Number.isFinite(raw.startMs)
      ? raw.startMs
      : localMidnightMs(raw.startDate);
  return {
    seasonId,
    label: text(raw.label) ?? seasonId,
    startDate: raw.startDate,
    startMs,
    rolloverId: text(raw.rolloverId) ?? seasonId,
    startedAtMs: typeof raw.startedAtMs === "number" ? raw.startedAtMs : startMs,
    activeRollover: text(raw.activeRollover),
    activeUndo: text(raw.activeUndo),
    previous: Array.isArray(raw.previous)
      ? (raw.previous.map(parsePastSeason).filter(Boolean) as PastSeason[])
      : [],
  };
};

export const parseSeasonsConfig = (data: unknown): SeasonsConfig => {
  const teams: Partial<Record<Team, SeasonEntry>> = {};
  const rawTeams = (data as Raw | null | undefined)?.teams;
  if (rawTeams && typeof rawTeams === "object") {
    Object.entries(rawTeams as Raw).forEach(([team, value]) => {
      const entry = parseSeasonEntry(value);
      if (entry) teams[team as Team] = entry;
    });
  }
  return { teams };
};

export async function loadSeasons(db: Firestore): Promise<SeasonsConfig> {
  const snap = await getDoc(configRef(db));
  return parseSeasonsConfig(snap.exists() ? snap.data() : null);
}

export function subscribeSeasons(
  db: Firestore,
  listener: (config: SeasonsConfig) => void,
  onError?: (err: unknown) => void
): () => void {
  return onSnapshot(
    configRef(db),
    (snap) => listener(parseSeasonsConfig(snap.exists() ? snap.data() : null)),
    (err) => onError?.(err)
  );
}

// ---- Sheet arithmetic on raw documents (pure) ----

const asArray = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const asMap = (value: unknown): Raw =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Raw) : {};

export const readSeasonId = (data: unknown): string | null =>
  text((data as Raw | null | undefined)?.seasonId);

const pickKeys = (source: Raw, keys: string[]): Raw => {
  const out: Raw = {};
  keys.forEach((key) => {
    if (source[key] !== undefined) out[key] = source[key];
  });
  return out;
};

const nameKey = (row: Raw): string =>
  `${String(row?.firstName ?? "").trim().toLowerCase()}|${String(row?.lastName ?? "")
    .trim()
    .toLowerCase()}`;

/** Same sheet row id, same account, or the same first and last name. */
export const isSamePerson = (a: Raw, b: Raw): boolean => {
  if (a?.id && b?.id && a.id === b.id) return true;
  if (a?.uid && b?.uid) return a.uid === b.uid;
  const key = nameKey(a);
  return key !== "|" && key === nameKey(b);
};

const countMarks = (records: Raw, rowIds: string[], dates: string[]): number => {
  let total = 0;
  rowIds.forEach((id) => {
    const row = asMap(records[id]);
    dates.forEach((date) => {
      if (row[date] === true) total += 1;
    });
  });
  return total;
};

export type BuiltSeasonSheet = {
  /** New sheet fields (no timestamps or season stamps: the caller adds those). */
  sheet: Raw;
  status: Raw;
  counts: SheetCounts;
  /** Rows of people moving up, ready to add to the other team's sheet. */
  moveRows: Raw[];
  closing: { startDate: string | null; endDate: string | null };
};

/**
 * The sheet a team starts its new season with: rows of the people staying,
 * and only the days on or after the season's first day.
 */
export function buildSeasonSheet(current: Raw | null, plan: SeasonPlan): BuiltSeasonSheet {
  const source = current ?? {};
  const rows = asArray(source.athletes).filter((row) => row && typeof row === "object");
  const leavingIds = new Set<string>();
  plan.leaving.forEach((person) => person.rowIds.forEach((id) => leavingIds.add(id)));

  const bump = (row: Raw): Raw =>
    plan.bumpGrades && row.grade !== undefined ? { ...row, grade: bumpGrade(row.grade) } : row;

  const kept = rows.filter((row) => !leavingIds.has(row.id)).map(bump);
  const keptIds = kept.map((row) => String(row.id));

  const allDates = asArray(source.dates).filter((d) => typeof d === "string") as string[];
  const carried = allDates.filter((d) => isIsoDate(d) && d >= plan.startDate);
  const archived = allDates.filter((d) => !carried.includes(d));

  const records = asMap(source.records);
  const selections = asMap(source.sessionSelections);
  const nextRecords: Raw = {};
  const nextSelections: Raw = {};
  keptIds.forEach((id) => {
    const marks = pickKeys(asMap(records[id]), carried);
    if (Object.keys(marks).length) nextRecords[id] = marks;
    const picks = pickKeys(asMap(selections[id]), carried);
    if (Object.keys(picks).length) nextSelections[id] = picks;
  });

  const sessionsByDate = pickKeys(asMap(source.sessionsByDate), carried);
  const sessionLocks = pickKeys(asMap(source.sessionLocks), carried);
  const lockedDates = pickKeys(asMap(source.lockedDates), carried);

  const moveRows: Raw[] = [];
  if (plan.moveUpTarget) {
    plan.leaving
      .filter((person) => person.choice === "moveUp")
      .forEach((person) => {
        const row = rows.find((candidate) => person.rowIds.includes(candidate.id));
        if (!row) return;
        moveRows.push({
          ...bump(row),
          ...(person.uid && !row.uid ? { uid: person.uid } : {}),
          level: plan.moveUpTarget,
        });
      });
  }

  const isoArchived = archived.filter(isIsoDate).sort();
  const count = (choice: LeavingChoice) =>
    plan.leaving.filter((person) => person.choice === choice).length;

  return {
    sheet: {
      dates: carried,
      athletes: kept,
      records: nextRecords,
      sessionSelections: nextSelections,
      sessionsByDate,
      sessionLocks,
      lockedDates,
      reviewedDuplicatePairKeys: [],
    },
    status: { dates: carried, sessionsByDate, sessionLocks, lockedDates },
    counts: {
      rowsBefore: rows.length,
      rowsKept: kept.length,
      datesArchived: archived.length,
      datesCarried: carried.length,
      marksArchived: countMarks(
        records,
        rows.map((row) => String(row.id)),
        archived
      ),
      graduated: count("graduated"),
      left: count("left"),
      movedUp: count("moveUp"),
    },
    moveRows,
    closing: {
      startDate: isoArchived[0] ?? null,
      endDate: isoArchived[isoArchived.length - 1] ?? null,
    },
  };
}

/**
 * Undo: the archived sheet, plus everything added to the sheet since the
 * season was started (new people, new days, new marks). Where both have a
 * mark for the same person and day, the newer one wins.
 */
export function mergeSheetsForUndo(archived: Raw | null, current: Raw | null): Raw {
  const old = archived ?? {};
  const now = current ?? {};
  const oldRows = asArray(old.athletes).filter((row) => row && typeof row === "object");
  const nowRows = asArray(now.athletes).filter((row) => row && typeof row === "object");

  // current row id -> id of the same person's row in the merged sheet
  const idMap = new Map<string, string>();
  const athletes = [...oldRows];
  nowRows.forEach((row) => {
    const match = oldRows.find((candidate) => isSamePerson(candidate, row));
    if (match) {
      idMap.set(String(row.id), String(match.id));
    } else {
      athletes.push(row);
      idMap.set(String(row.id), String(row.id));
    }
  });

  const dates = Array.from(
    new Set([...asArray(old.dates), ...asArray(now.dates)].filter((d) => typeof d === "string"))
  ).sort();

  const mergePerRow = (oldMap: Raw, nowMap: Raw): Raw => {
    const out: Raw = {};
    Object.entries(oldMap).forEach(([id, value]) => {
      out[id] = { ...asMap(value) };
    });
    Object.entries(nowMap).forEach(([id, value]) => {
      const target = idMap.get(id);
      if (!target) return;
      out[target] = { ...asMap(out[target]), ...asMap(value) };
    });
    return out;
  };

  return {
    dates,
    athletes,
    records: mergePerRow(asMap(old.records), asMap(now.records)),
    sessionSelections: mergePerRow(asMap(old.sessionSelections), asMap(now.sessionSelections)),
    sessionsByDate: { ...asMap(old.sessionsByDate), ...asMap(now.sessionsByDate) },
    sessionLocks: { ...asMap(old.sessionLocks), ...asMap(now.sessionLocks) },
    lockedDates: { ...asMap(old.lockedDates), ...asMap(now.lockedDates) },
    reviewedDuplicatePairKeys: asArray(old.reviewedDuplicatePairKeys),
  };
}

// ---- Journal ----

const parseJournal = (id: string, data: Raw): RolloverJournal => ({
  id,
  team: data.team,
  status: data.status,
  plan: data.plan,
  steps: asMap(data.steps),
  before: data.before,
  counts: data.counts,
  moveRows: asArray(data.moveRows),
  targetRowsAdded: asArray(data.targetRowsAdded),
  missingProfiles: asArray(data.missingProfiles),
  error: text(data.error) ?? undefined,
});

const isDenied = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === "permission-denied";

export async function loadRollover(
  db: Firestore,
  rolloverId: string
): Promise<RolloverJournal | null> {
  const snap = await getDoc(journalRef(db, rolloverId));
  return snap.exists() ? parseJournal(rolloverId, snap.data()) : null;
}

const validatePlan = (plan: SeasonPlan): void => {
  const bad = (detail: string) => new SeasonError("season/invalid-plan", detail);
  if (!plan.team) throw bad("team");
  if (!plan.rolloverId) throw bad("id");
  if (!text(plan.label)) throw bad("season name");
  if (!isIsoDate(plan.startDate)) throw bad("start date");
  if (!isIsoDate(plan.today) || plan.startDate > plan.today) throw bad("start date in the future");
  if (!Number.isFinite(plan.startMs) || !Number.isFinite(plan.nowMs)) throw bad("time");
  if (!text(plan.startedBy)) throw bad("admin");
  if (plan.leaving.some((person) => person.choice === "moveUp") && !plan.moveUpTarget) {
    throw bad("move-up team");
  }
  if (plan.moveUpTarget === plan.team) throw bad("move-up team");
};

// Firestore refuses undefined values; the plan comes from a form.
const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// ---- Start ----

type ProgressFn = (progress: SeasonProgress) => void;

/**
 * Start a new season for one team. Safe to call again with the same plan (or
 * through resumeSeason) if it was interrupted: every step checks what is
 * already done.
 */
export async function startSeason(
  db: Firestore,
  rawPlan: SeasonPlan,
  onProgress?: ProgressFn
): Promise<RolloverJournal> {
  validatePlan(rawPlan);
  const plan = clean(rawPlan);
  const jRef = journalRef(db, plan.rolloverId);

  // Creating the journal is also the permission check: only an admin session
  // can, and only once the season rules are published. Nothing has changed if
  // this fails.
  onProgress?.({ step: "journal" });
  try {
    const existing = await getDoc(jRef);
    if (!existing.exists()) {
      await setDoc(jRef, {
        team: plan.team,
        status: "running",
        plan,
        steps: {},
        startedBy: plan.startedBy,
        startedAtMs: plan.nowMs,
        createdAt: serverTimestamp(),
      });
    } else if (existing.data().status === "undone" || existing.data().status === "undoing") {
      throw new SeasonError("season/already-undone");
    }
  } catch (err) {
    if (isDenied(err)) throw new SeasonError("season/not-allowed");
    throw err;
  }

  onProgress?.({ step: "sheet" });
  try {
    await runTransaction(db, async (tx) => {
      const [jSnap, cSnap, sSnap] = [
        await tx.get(jRef),
        await tx.get(configRef(db)),
        await tx.get(sheetRef(db, plan.team)),
      ];
      const journal = jSnap.exists() ? jSnap.data() : null;
      if (!journal) throw new SeasonError("season/not-found");
      // A commit that succeeded but whose answer was lost is retried by the
      // SDK. Without this check the retry would archive the fresh sheet.
      if (asMap(journal.steps).sheet) return;

      const config = parseSeasonsConfig(cSnap.exists() ? cSnap.data() : null);
      const current = config.teams[plan.team] ?? null;
      if (
        (current?.activeRollover && current.activeRollover !== plan.rolloverId) ||
        current?.activeUndo
      ) {
        throw new SeasonError("season/another-running");
      }
      if (current && plan.startDate <= current.startDate) {
        throw new SeasonError("season/start-not-after-current", current.startDate);
      }
      const moving = plan.leaving.some((person) => person.choice === "moveUp");
      if (moving && plan.moveUpTarget) {
        const target = config.teams[plan.moveUpTarget];
        // The athletes' rows go onto the other team's NEW sheet, so that team
        // has to be in its new season already.
        if (
          !target ||
          target.activeRollover ||
          target.activeUndo ||
          target.startedAtMs <= (current?.startedAtMs ?? 0)
        ) {
          throw new SeasonError("season/start-target-first");
        }
      }

      const raw = sSnap.exists() ? (sSnap.data() as Raw) : null;
      const built = buildSeasonSheet(raw, plan);
      const hadArchive =
        !!raw && (asArray(raw.athletes).length > 0 || asArray(raw.dates).length > 0);
      const closing: PastSeason = {
        seasonId: current?.seasonId ?? null,
        label: current?.label ?? plan.closingLabel,
        startDate: current?.startDate ?? built.closing.startDate,
        endDate: built.closing.endDate,
        archiveId: hadArchive ? plan.rolloverId : null,
      };

      if (hadArchive) {
        tx.set(archiveRef(db, plan.rolloverId), {
          team: plan.team,
          rolloverId: plan.rolloverId,
          seasonId: closing.seasonId,
          label: closing.label,
          startDate: closing.startDate,
          endDate: closing.endDate,
          archivedAt: serverTimestamp(),
          archivedBy: plan.startedBy,
          sheet: raw,
        });
      }

      // Full overwrite, never a merge: a merge would leave last season's marks
      // behind under the same row ids.
      tx.set(sheetRef(db, plan.team), {
        ...built.sheet,
        seasonId: plan.rolloverId,
        seasonLabel: plan.label,
        seasonStartDate: plan.startDate,
        seasonSetAt: serverTimestamp(),
        seasonWriteAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(statusRef(db, plan.team), {
        ...built.status,
        seasonId: plan.rolloverId,
        updatedAt: serverTimestamp(),
      });

      const entry: SeasonEntry = {
        seasonId: plan.rolloverId,
        label: plan.label,
        startDate: plan.startDate,
        startMs: plan.startMs,
        rolloverId: plan.rolloverId,
        startedAtMs: plan.nowMs,
        activeRollover: plan.rolloverId,
        previous: [
          ...(current?.previous ?? []),
          ...(current || hadArchive ? [closing] : []),
        ],
      };
      if (cSnap.exists()) {
        tx.update(
          configRef(db),
          new FieldPath("teams", plan.team),
          entry,
          "updatedAt",
          serverTimestamp()
        );
      } else {
        tx.set(configRef(db), { teams: { [plan.team]: entry }, updatedAt: serverTimestamp() });
      }

      tx.update(jRef, {
        status: "running",
        "steps.sheet": true,
        before: {
          configEntry: current ? clean(current) : null,
          sheetSeasonId: readSeasonId(raw),
          hadArchive,
        },
        counts: built.counts,
        moveRows: clean(built.moveRows),
        updatedAt: serverTimestamp(),
      });
    });
  } catch (err) {
    if (isSeasonError(err) && err.code !== "season/not-found") {
      // Nothing was changed. Close the journal so it is not offered for resume.
      await updateDoc(jRef, { status: "failed", error: err.code }).catch(() => undefined);
    }
    if (isDenied(err)) throw new SeasonError("season/not-allowed");
    throw err;
  }

  return finishStart(db, plan.rolloverId, onProgress);
}

/** Carry on with a start that was interrupted (lost connection, closed tab). */
export async function resumeSeason(
  db: Firestore,
  rolloverId: string,
  onProgress?: ProgressFn
): Promise<RolloverJournal> {
  const journal = await loadRollover(db, rolloverId);
  if (!journal) throw new SeasonError("season/not-found");
  if (journal.status === "done") return journal;
  if (journal.status !== "running") throw new SeasonError("season/already-undone");
  if (!journal.steps.sheet) return startSeason(db, journal.plan, onProgress);
  return finishStart(db, rolloverId, onProgress);
}

async function finishStart(
  db: Firestore,
  rolloverId: string,
  onProgress?: ProgressFn
): Promise<RolloverJournal> {
  const jRef = journalRef(db, rolloverId);
  const journal = await loadRollover(db, rolloverId);
  if (!journal) throw new SeasonError("season/not-found");
  if (journal.status === "done") return journal;
  if (!journal.steps.sheet) throw new SeasonError("season/not-found");
  const plan = journal.plan;

  // Rows of the people moving up go onto the other team's sheet.
  const target = plan.moveUpTarget ?? null;
  if (target && (journal.moveRows?.length ?? 0) > 0 && !journal.steps.targetSheet) {
    onProgress?.({ step: "targetSheet" });
    await runTransaction(db, async (tx) => {
      const jSnap = await tx.get(jRef);
      if (asMap(jSnap.data()?.steps).targetSheet) return;
      const cSnap = await tx.get(configRef(db));
      const tSnap = await tx.get(sheetRef(db, target));
      const targetSeason = parseSeasonsConfig(cSnap.exists() ? cSnap.data() : null).teams[target];
      const existing = tSnap.exists() ? asArray(tSnap.data().athletes) : [];
      const added: Raw[] = [];
      (journal.moveRows ?? []).forEach((row) => {
        const known = [...existing, ...added].some((candidate) => isSamePerson(candidate, row));
        if (!known) added.push(row);
      });
      if (added.length) {
        if (tSnap.exists()) {
          // update() keeps the sheet's seasonId, so this is an ordinary
          // stamped write as far as the rules are concerned.
          tx.update(sheetRef(db, target), {
            athletes: [...existing, ...added],
            seasonWriteAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.set(sheetRef(db, target), {
            dates: [],
            athletes: added,
            records: {},
            seasonId: targetSeason?.seasonId ?? plan.rolloverId,
            seasonSetAt: serverTimestamp(),
            seasonWriteAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
      tx.update(jRef, {
        "steps.targetSheet": true,
        targetRowsAdded: added.map((row) => String(row.id)),
        updatedAt: serverTimestamp(),
      });
    });
  }

  // Hide the people who are not coming back on this team. This is the only
  // write to a profile, and it is one field: inactiveTeams.<team>.
  const withAccounts = plan.leaving.filter((person) => !!person.uid);
  const missing: string[] = [];
  let done = 0;
  onProgress?.({ step: "profiles", done, total: withAccounts.length });
  for (const person of withAccounts) {
    const uid = person.uid as string;
    try {
      if (person.choice === "moveUp" && target) {
        await retagSessions(db, uid, plan.team, target, rolloverId);
      }
      await updateDoc(profileRef(db, uid), new FieldPath("inactiveTeams", plan.team), {
        reason: person.choice === "moveUp" ? "movedUp" : person.choice,
        ...(person.choice === "moveUp" && target ? { to: target } : {}),
        seasonId: plan.rolloverId,
        rolloverId,
        at: serverTimestamp(),
        by: plan.startedBy,
      });
    } catch (err) {
      // An account deleted since the review screen was opened: nothing to hide.
      if ((err as { code?: unknown } | null)?.code !== "not-found") throw err;
      missing.push(uid);
    }
    done += 1;
    onProgress?.({ step: "profiles", done, total: withAccounts.length });
  }

  onProgress?.({ step: "finish" });
  await runTransaction(db, async (tx) => {
    const cSnap = await tx.get(configRef(db));
    const entry = parseSeasonsConfig(cSnap.exists() ? cSnap.data() : null).teams[plan.team];
    if (entry?.activeRollover === rolloverId) {
      tx.update(
        configRef(db),
        new FieldPath("teams", plan.team, "activeRollover"),
        deleteField(),
        "updatedAt",
        serverTimestamp()
      );
    }
    tx.update(jRef, {
      status: "done",
      "steps.profiles": true,
      missingProfiles: missing,
      finishedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  return (await loadRollover(db, rolloverId)) as RolloverJournal;
}

const BATCH = 400;

/** Re-label an athlete's lifts from one team to another. Re-runnable. */
async function retagSessions(
  db: Firestore,
  uid: string,
  from: Team,
  to: Team,
  rolloverId: string
): Promise<number> {
  const snap = await getDocs(
    query(collection(db, "athletes", uid, "sessions"), where("team", "==", from))
  );
  for (let i = 0; i < snap.docs.length; i += BATCH) {
    const batch = writeBatch(db);
    snap.docs.slice(i, i + BATCH).forEach((session) => {
      batch.update(session.ref, { team: to, movedFromTeam: from, movedBy: rolloverId });
    });
    await batch.commit();
  }
  return snap.docs.length;
}

/** Put back the team label on lifts that this season start re-labelled. */
async function untagSessions(db: Firestore, uid: string, rolloverId: string): Promise<number> {
  const snap = await getDocs(
    query(collection(db, "athletes", uid, "sessions"), where("movedBy", "==", rolloverId))
  );
  for (let i = 0; i < snap.docs.length; i += BATCH) {
    const batch = writeBatch(db);
    snap.docs.slice(i, i + BATCH).forEach((session) => {
      const from = session.data().movedFromTeam;
      batch.update(session.ref, {
        ...(typeof from === "string" && from ? { team: from } : {}),
        movedFromTeam: deleteField(),
        movedBy: deleteField(),
      });
    });
    await batch.commit();
  }
  return snap.docs.length;
}

// ---- Undo ----

/**
 * Undo a team's latest season start. The sheet goes back to the archived one
 * plus anything added since, hidden athletes come back, and moved lifts get
 * their old team label. Training maxes and weeks were never changed, so there
 * is nothing to restore there.
 *
 * groupTeams: the teams of the same sport and program (varsity + junior high).
 */
export async function undoSeason(
  db: Firestore,
  rolloverId: string,
  groupTeams: Team[],
  onProgress?: ProgressFn
): Promise<RolloverJournal> {
  const jRef = journalRef(db, rolloverId);
  let journal: RolloverJournal | null;
  try {
    journal = await loadRollover(db, rolloverId);
  } catch (err) {
    if (isDenied(err)) throw new SeasonError("season/not-allowed");
    throw err;
  }
  if (!journal) throw new SeasonError("season/not-found");
  if (journal.status === "undone") throw new SeasonError("season/already-undone");
  const plan = journal.plan;
  const team = plan.team;

  if (!journal.steps.sheet) {
    // The start never got as far as changing anything.
    await updateDoc(jRef, { status: "undone", updatedAt: serverTimestamp() });
    return (await loadRollover(db, rolloverId)) as RolloverJournal;
  }

  onProgress?.({ step: "sheet" });
  await runTransaction(db, async (tx) => {
    const jSnap = await tx.get(jRef);
    const live = jSnap.exists() ? jSnap.data() : null;
    if (!live) throw new SeasonError("season/not-found");
    if (live.status === "undone") throw new SeasonError("season/already-undone");
    if (asMap(live.steps).sheetRestored) return;

    const cSnap = await tx.get(configRef(db));
    const config = parseSeasonsConfig(cSnap.exists() ? cSnap.data() : null);
    const entry = config.teams[team];
    if (!entry || entry.rolloverId !== rolloverId) throw new SeasonError("season/not-latest");
    const later = groupTeams.find((other) => {
      const otherEntry = config.teams[other];
      return other !== team && !!otherEntry && otherEntry.startedAtMs > entry.startedAtMs;
    });
    if (later) throw new SeasonError("season/undo-other-first", later);

    const before = (live.before ?? {}) as NonNullable<RolloverJournal["before"]>;
    const aSnap = before.hadArchive ? await tx.get(archiveRef(db, rolloverId)) : null;
    const sSnap = await tx.get(sheetRef(db, team));
    const archived = aSnap?.exists() ? (aSnap.data().sheet as Raw) : null;
    const merged = mergeSheetsForUndo(archived, sSnap.exists() ? (sSnap.data() as Raw) : null);

    // The restored sheet always carries a season id, even if the team had no
    // season before: devices still holding the copy they loaded during the
    // undone season must not be able to save it over the restored sheet.
    const seasonId = before.sheetSeasonId ?? `before-${rolloverId}`;
    tx.set(sheetRef(db, team), {
      ...merged,
      seasonId,
      seasonSetAt: serverTimestamp(),
      seasonWriteAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    tx.set(statusRef(db, team), {
      dates: merged.dates,
      sessionsByDate: merged.sessionsByDate,
      sessionLocks: merged.sessionLocks,
      lockedDates: merged.lockedDates,
      seasonId,
      updatedAt: serverTimestamp(),
    });
    // Keep the config entry marked with `activeUndo` until profiles, sessions,
    // and any moved target rows are restored so an interrupted undo stays
    // visible and resumable on the Seasons screen (and blocks conflicting starts
    // or out-of-order varsity undos).
    tx.update(
      configRef(db),
      new FieldPath("teams", team, "activeUndo"),
      rolloverId,
      new FieldPath("teams", team, "activeRollover"),
      deleteField(),
      "updatedAt",
      serverTimestamp()
    );
    tx.update(jRef, {
      status: "undoing",
      "steps.sheetRestored": true,
      updatedAt: serverTimestamp(),
    });
  });

  const withAccounts = plan.leaving.filter((person) => !!person.uid);
  let done = 0;
  onProgress?.({ step: "profiles", done, total: withAccounts.length });
  for (const person of withAccounts) {
    const uid = person.uid as string;
    const snap = await getDoc(profileRef(db, uid));
    if (snap.exists()) {
      // Only un-hide what this start hid. A coach may have changed it since.
      const hidden = asMap(asMap(snap.data().inactiveTeams)[team]);
      if (hidden.rolloverId === rolloverId) {
        await updateDoc(profileRef(db, uid), new FieldPath("inactiveTeams", team), deleteField());
      }
    }
    if (person.choice === "moveUp") await untagSessions(db, uid, rolloverId);
    done += 1;
    onProgress?.({ step: "profiles", done, total: withAccounts.length });
  }

  const target = plan.moveUpTarget ?? null;
  const addedIds = journal.targetRowsAdded ?? [];
  if (target && addedIds.length) {
    onProgress?.({ step: "targetSheet" });
    await runTransaction(db, async (tx) => {
      const tSnap = await tx.get(sheetRef(db, target));
      if (!tSnap.exists()) return;
      const data = tSnap.data() as Raw;
      const records = asMap(data.records);
      // A moved row that already has attendance on the other team stays.
      const removable = addedIds.filter(
        (id) => !Object.values(asMap(records[id])).some((mark) => mark === true)
      );
      if (!removable.length) return;
      const args: unknown[] = [];
      removable.forEach((id) => {
        args.push(new FieldPath("records", id), deleteField());
        args.push(new FieldPath("sessionSelections", id), deleteField());
      });
      (tx.update as (...all: unknown[]) => unknown)(
        sheetRef(db, target),
        "athletes",
        asArray(data.athletes).filter((row) => !removable.includes(String(row?.id))),
        "seasonWriteAt",
        serverTimestamp(),
        "updatedAt",
        serverTimestamp(),
        ...args
      );
    });
  }

  onProgress?.({ step: "finish" });
  await runTransaction(db, async (tx) => {
    const [jSnap, cSnap] = [await tx.get(jRef), await tx.get(configRef(db))];
    const live = jSnap.exists() ? jSnap.data() : null;
    if (!live || live.status === "undone") return;
    const before = (live.before ?? {}) as NonNullable<RolloverJournal["before"]>;
    if (cSnap.exists()) {
      const config = parseSeasonsConfig(cSnap.data());
      const entry = config.teams[team];
      if (entry?.rolloverId === rolloverId || entry?.activeUndo === rolloverId) {
        tx.update(
          configRef(db),
          new FieldPath("teams", team),
          before.configEntry ? before.configEntry : deleteField(),
          "updatedAt",
          serverTimestamp()
        );
      }
    }
    tx.update(jRef, {
      status: "undone",
      undoneAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return (await loadRollover(db, rolloverId)) as RolloverJournal;
}

// ---- Past seasons ----

export type SeasonArchive = {
  id: string;
  team: Team;
  label: string;
  startDate: string | null;
  endDate: string | null;
  /** The attendance sheet document exactly as it was when the season closed. */
  sheet: Raw;
};

export async function loadSeasonArchive(
  db: Firestore,
  archiveId: string
): Promise<SeasonArchive | null> {
  const snap = await getDoc(archiveRef(db, archiveId));
  if (!snap.exists()) return null;
  const data = snap.data() as Raw;
  return {
    id: archiveId,
    team: data.team,
    label: text(data.label) ?? "Earlier season",
    startDate: isIsoDate(data.startDate) ? data.startDate : null,
    endDate: isIsoDate(data.endDate) ? data.endDate : null,
    sheet: asMap(data.sheet),
  };
}

// ---- Review list for the Start New Season screen (pure) ----

export type ReviewChoice = "returning" | LeavingChoice;

export type ReviewPerson = {
  key: string;
  uid?: string;
  rowIds: string[];
  name: string;
  grade: string;
  onSheet: boolean;
  hasAccount: boolean;
  choice: ReviewChoice;
};

/** School years turn over on July 1: "2026-05-21" is in the year starting 2025. */
export const schoolYearOf = (iso: string): number =>
  monthOf(iso) >= 7 ? yearOf(iso) : yearOf(iso) - 1;

/** The most recent day on a sheet, or null when it has none. */
export const lastSheetDate = (sheet: Raw | null | undefined): string | null => {
  const dates = asArray(sheet?.dates).filter(isIsoDate).sort();
  return dates.length ? dates[dates.length - 1] : null;
};

/**
 * Everyone the admin decides about: the team's athletes with an account plus
 * the rows on its sheet, one line per person.
 *
 * gradesAreLastYear: the grades on the sheet were entered last school year, so
 * a 12 has graduated and (on a junior-high team) an 8 is moving up.
 */
export function buildReviewList(input: {
  accounts: Array<{ uid: string; firstName?: string; lastName?: string }>;
  rows: Raw[];
  gradesAreLastYear: boolean;
  juniorHigh: boolean;
  canMoveUp: boolean;
}): ReviewPerson[] {
  const rows = input.rows.filter((row) => row && typeof row === "object" && row.id);
  const used = new Set<string>();
  const people: Array<ReviewPerson & { sort: string }> = [];

  const gradeOf = (list: Raw[]): string => {
    const found = list.map((row) => String(row.grade ?? "").trim()).find((grade) => grade);
    return found ?? "";
  };
  const choiceFor = (grade: string): ReviewChoice => {
    if (!input.gradesAreLastYear) return "returning";
    if (!input.juniorHigh && grade === "12") return "graduated";
    if (input.juniorHigh && grade === "8" && input.canMoveUp) return "moveUp";
    return "returning";
  };
  const displayName = (first: unknown, last: unknown): string =>
    `${String(first ?? "").trim()} ${String(last ?? "").trim()}`.trim() || "No name";

  input.accounts.forEach((account) => {
    const self = { uid: account.uid, firstName: account.firstName, lastName: account.lastName };
    const mine = rows.filter(
      (row) => !used.has(row.id) && (row.uid ? row.uid === account.uid : isSamePerson(row, self))
    );
    mine.forEach((row) => used.add(row.id));
    const grade = gradeOf(mine);
    people.push({
      key: `u:${account.uid}`,
      uid: account.uid,
      rowIds: mine.map((row) => String(row.id)),
      name: displayName(account.firstName, account.lastName),
      grade,
      onSheet: mine.length > 0,
      hasAccount: true,
      choice: choiceFor(grade),
      sort: `${String(account.lastName ?? "").toLowerCase()} ${String(account.firstName ?? "").toLowerCase()}`,
    });
  });

  rows.forEach((row) => {
    if (used.has(row.id)) return;
    const mine = rows.filter((other) => !used.has(other.id) && isSamePerson(other, row));
    mine.forEach((other) => used.add(other.id));
    const grade = gradeOf(mine);
    people.push({
      key: `r:${row.id}`,
      rowIds: mine.map((other) => String(other.id)),
      name: displayName(row.firstName, row.lastName),
      grade,
      onSheet: true,
      hasAccount: false,
      choice: choiceFor(grade),
      sort: `${String(row.lastName ?? "").toLowerCase()} ${String(row.firstName ?? "").toLowerCase()}`,
    });
  });

  return people
    .sort((a, b) => a.sort.localeCompare(b.sort))
    .map(({ sort: _sort, ...person }) => person);
}

/** The people who are not staying, in the shape the engine takes. */
export const leavingFromReview = (people: ReviewPerson[]): LeavingAthlete[] =>
  people
    .filter((person) => person.choice !== "returning")
    .map((person) => ({
      ...(person.uid ? { uid: person.uid } : {}),
      rowIds: person.rowIds,
      name: person.name,
      choice: person.choice as LeavingChoice,
    }));

/** A team's attendance sheet document exactly as stored (null when there is none). */
export async function loadRawSheet(db: Firestore, team: Team): Promise<Raw | null> {
  const snap = await getDoc(sheetRef(db, team));
  return snap.exists() ? (snap.data() as Raw) : null;
}

export type ArchiveGridRow = {
  id: string;
  name: string;
  grade: string;
  marks: boolean[];
  attended: number;
  percent: number | null;
};

/** A sheet as a read-only grid: one row per athlete, one column per day. */
export function sheetToGrid(sheet: Raw | null | undefined): {
  dates: string[];
  rows: ArchiveGridRow[];
} {
  const dates = (asArray(sheet?.dates).filter((d) => typeof d === "string") as string[])
    .slice()
    .sort();
  const records = asMap(sheet?.records);
  const rows = asArray(sheet?.athletes)
    .filter((row) => row && typeof row === "object" && row.id)
    .map((row) => {
      const marks = dates.map((date) => asMap(records[row.id])[date] === true);
      const attended = marks.filter(Boolean).length;
      return {
        id: String(row.id),
        name:
          `${String(row.lastName ?? "").trim()}, ${String(row.firstName ?? "").trim()}`.replace(
            /^, |, $/g,
            ""
          ) || "No name",
        grade: String(row.grade ?? "").trim(),
        marks,
        attended,
        percent: dates.length ? Math.round((attended / dates.length) * 100) : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { dates, rows };
}

const csvCell = (value: string | number): string => {
  const cell = String(value);
  // A leading = + - @ would be run as a formula by spreadsheet programs.
  const safe = /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function gridToCsv(grid: { dates: string[]; rows: ArchiveGridRow[] }): string {
  const lines = [["Athlete", "Grade", ...grid.dates, "Attended", "Days", "Percent"]];
  grid.rows.forEach((row) => {
    lines.push([
      row.name,
      row.grade,
      ...row.marks.map((mark) => (mark ? "X" : "")),
      String(row.attended),
      String(grid.dates.length),
      row.percent == null ? "" : `${row.percent}%`,
    ]);
  });
  return lines.map((line) => line.map(csvCell).join(",")).join("\r\n");
}
