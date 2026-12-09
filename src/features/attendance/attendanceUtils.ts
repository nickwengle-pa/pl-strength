import {
  buildDefaultAttendanceSessions,
  TEAM_DEFINITIONS,
  type AttendanceAthlete,
  type AttendanceCheckin,
  type AttendanceSession,
  type AttendanceSheet,
  type Team,
} from "../../lib/db";

export const ALL_TEAMS: Team[] = TEAM_DEFINITIONS.map((definition) => definition.id as Team);
export const DEFAULT_FOOTBALL_TEAMS: Team[] = TEAM_DEFINITIONS.filter(
  (definition) => definition.sport === "football" && definition.program === "coed"
).map((definition) => definition.id as Team);
export const FALLBACK_TEAMS: Team[] =
  DEFAULT_FOOTBALL_TEAMS.length > 0 ? DEFAULT_FOOTBALL_TEAMS : ALL_TEAMS;

export const createEmptySheet = (team: Team): AttendanceSheet => ({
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
});

export const buildDuplicatePairKey = (firstId: string, secondId: string): string =>
  [firstId, secondId]
    .map((value) => value.trim())
    .filter(Boolean)
    .sort()
    .join("__");

export const sanitizeDuplicatePairKey = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || !trimmed.includes("__")) return "";
  const parts = trimmed.split("__");
  if (parts.length !== 2) return "";
  const normalized = parts
    .map((part) => part.trim().replace(/[^a-zA-Z0-9_-]/g, ""))
    .filter(Boolean)
    .sort();
  if (normalized.length !== 2) return "";
  return `${normalized[0]}__${normalized[1]}`;
};

export const normalizeReviewedDuplicatePairKeys = (raw: unknown): string[] => {
  const source = Array.isArray(raw) ? raw : [];
  const next: string[] = [];
  const seen = new Set<string>();
  source.forEach((entry) => {
    const key = sanitizeDuplicatePairKey(entry);
    if (!key || seen.has(key)) return;
    seen.add(key);
    next.push(key);
  });
  return next;
};

export const mergeReviewedDuplicatePairKeys = (
  current: unknown,
  additions: string[]
): string[] => {
  const merged = normalizeReviewedDuplicatePairKeys(current);
  const seen = new Set(merged);
  additions.forEach((entry) => {
    const key = sanitizeDuplicatePairKey(entry);
    if (!key || seen.has(key)) return;
    seen.add(key);
    merged.push(key);
  });
  return merged;
};

export const normalizeRuntimeSheet = (
  sheet: AttendanceSheet | undefined,
  team: Team
): AttendanceSheet => {
  if (!sheet || typeof sheet !== "object") {
    return createEmptySheet(team);
  }
  const dates = Array.isArray(sheet.dates) ? sheet.dates : [];
  const athletes = Array.isArray(sheet.athletes) ? sheet.athletes : [];
  const records =
    sheet.records && typeof sheet.records === "object" && !Array.isArray(sheet.records)
      ? sheet.records
      : {};
  const sessionSelectionsSource =
    sheet.sessionSelections &&
    typeof sheet.sessionSelections === "object" &&
    !Array.isArray(sheet.sessionSelections)
      ? sheet.sessionSelections
      : {};
  const sessionsSource =
    sheet.sessionsByDate &&
    typeof sheet.sessionsByDate === "object" &&
    !Array.isArray(sheet.sessionsByDate)
      ? sheet.sessionsByDate
      : {};
  const sessionLocksSource =
    sheet.sessionLocks &&
    typeof sheet.sessionLocks === "object" &&
    !Array.isArray(sheet.sessionLocks)
      ? sheet.sessionLocks
      : {};
  const lockedSource =
    sheet.lockedDates &&
    typeof sheet.lockedDates === "object" &&
    !Array.isArray(sheet.lockedDates)
      ? sheet.lockedDates
      : {};
  const sessionsByDate: AttendanceSheet["sessionsByDate"] = {};
  const sessionLocks: AttendanceSheet["sessionLocks"] = {};
  const sessionSelections: AttendanceSheet["sessionSelections"] = {};
  const lockedDates: Record<string, boolean> = {};
  const reviewedDuplicatePairKeys = normalizeReviewedDuplicatePairKeys(
    sheet.reviewedDuplicatePairKeys
  );
  dates.forEach((date) => {
    const sessionsRaw = Array.isArray(sessionsSource[date]) ? sessionsSource[date] : [];
    const normalizedSessions: AttendanceSession[] = [];
    const seenKeys = new Set<string>();
    sessionsRaw.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const rawKey =
        typeof (entry as any).key === "string" && (entry as any).key.trim()
          ? (entry as any).key.trim()
          : `session-${index + 1}`;
      const key = rawKey.replace(/[^a-zA-Z0-9_-]/g, "-");
      const label =
        typeof (entry as any).label === "string" && (entry as any).label.trim()
          ? (entry as any).label.trim().slice(0, 60)
          : `Session ${index + 1}`;
      if (!key || seenKeys.has(key)) return;
      seenKeys.add(key);
      normalizedSessions.push({ key, label });
    });

    const sessions =
      normalizedSessions.length > 0
        ? normalizedSessions
        : [{ key: "session-1", label: "After School" }];
    const lockRowSource =
      sessionLocksSource[date] &&
      typeof sessionLocksSource[date] === "object" &&
      !Array.isArray(sessionLocksSource[date])
        ? (sessionLocksSource[date] as Record<string, unknown>)
        : {};
    const lockAll = lockedSource[date] === true;
    const lockRow: Record<string, boolean> = {};
    sessions.forEach((session) => {
      lockRow[session.key] = lockAll || lockRowSource[session.key] === true;
    });
    sessionsByDate[date] = sessions;
    sessionLocks[date] = lockRow;
    lockedDates[date] = lockAll || sessions.every((session) => lockRow[session.key] === true);
  });
  athletes.forEach((athlete) => {
    const sourceRow =
      sessionSelectionsSource[athlete.id] &&
      typeof sessionSelectionsSource[athlete.id] === "object" &&
      !Array.isArray(sessionSelectionsSource[athlete.id])
        ? (sessionSelectionsSource[athlete.id] as Record<string, unknown>)
        : {};
    const row: Record<string, string> = {};
    dates.forEach((date) => {
      if (records[athlete.id]?.[date] !== true) return;
      const sessionsForDate = sessionsByDate[date] ?? [];
      if (sessionsForDate.length === 0) return;
      const rawKey =
        typeof sourceRow[date] === "string" && sourceRow[date]
          ? sourceRow[date].trim().replace(/[^a-zA-Z0-9_-]/g, "-")
          : "";
      if (rawKey && sessionsForDate.some((session) => session.key === rawKey)) {
        row[date] = rawKey;
        return;
      }
      row[date] = sessionsForDate[0].key;
    });
    sessionSelections[athlete.id] = row;
  });
  return {
    ...createEmptySheet(team),
    ...sheet,
    team,
    dates,
    athletes,
    records,
    sessionSelections,
    sessionsByDate,
    sessionLocks,
    lockedDates,
    reviewedDuplicatePairKeys,
  };
};

export const createId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(16).slice(2);
  return `ath-${Date.now().toString(16)}-${random}`;
};

export const formatDateInput = (value: Date): string => {
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60000);
  const year = local.getFullYear();
  const month = `${local.getMonth() + 1}`.padStart(2, "0");
  const day = `${local.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export type AttendanceTier = "high" | "watch" | "low";
export type ReportRangePreset =
  | "all_dates"
  | "last_7_days"
  | "last_14_days"
  | "last_30_days"
  | "this_week"
  | "last_week"
  | "last_4_weeks"
  | "last_8_weeks"
  | "this_month"
  | "last_month"
  | "summer_to_date"
  | "last_12_sessions"
  | "custom";

export type WeeklySummary = {
  attended: number;
  total: number;
  pct: number;
};

export type AttendanceReportWeek = {
  key: string;
  label: string;
  dates: string[];
};

export type AttendanceReportRow = {
  athlete: AttendanceSheet["athletes"][number];
  attended: number;
  missed: number;
  pct: number;
  lastSixPct: number;
  missedStreak: number;
  sessionMix: string;
  sessionCountsByLabel: Record<string, number>;
  tier: AttendanceTier;
  weekly: Record<string, WeeklySummary>;
};

export type ReviewStatusModalType = "approved" | "rejected" | null;
export type AddDateSessionDraft = {
  id: string;
  label: string;
};

export type TableRangePreset =
  | "this_week"
  | "last_week"
  | "last_14_days"
  | "last_30_days"
  | "last_8_weeks"
  | "all_dates";

export const TABLE_RANGE_OPTIONS: Array<{ value: TableRangePreset; label: string }> = [
  { value: "this_week", label: "This Week" },
  { value: "last_week", label: "Last Week" },
  { value: "last_14_days", label: "Last 2 Weeks" },
  { value: "last_30_days", label: "Last Month" },
  { value: "last_8_weeks", label: "Last 2 Months" },
  { value: "all_dates", label: "All Dates" },
];

export const HIGH_ATTENDANCE_THRESHOLD = 85;
export const LOW_ATTENDANCE_THRESHOLD = 70;

export const REPORT_RANGE_PRESET_OPTIONS: Array<{
  value: ReportRangePreset;
  label: string;
}> = [
  { value: "all_dates", label: "All Available Dates" },
  { value: "last_7_days", label: "Last 7 Days" },
  { value: "last_14_days", label: "Last 14 Days" },
  { value: "last_30_days", label: "Last 30 Days" },
  { value: "this_week", label: "This Week" },
  { value: "last_week", label: "Last Week" },
  { value: "last_4_weeks", label: "Last 4 Weeks" },
  { value: "last_8_weeks", label: "Last 8 Weeks" },
  { value: "this_month", label: "This Month" },
  { value: "last_month", label: "Last Month" },
  { value: "summer_to_date", label: "Summer To Date" },
  { value: "last_12_sessions", label: "Last 12 Sessions" },
  { value: "custom", label: "Custom Range" },
];

export const parseLocalDate = (value: string): Date | null => {
  if (!value) return null;
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const shiftDateByDays = (date: Date, days: number): Date => {
  const shifted = new Date(date);
  shifted.setDate(shifted.getDate() + days);
  return shifted;
};

export const firstDayOfMonth = (date: Date): Date =>
  new Date(date.getFullYear(), date.getMonth(), 1);

export const mondayOfWeek = (date: Date): Date => {
  const day = date.getDay();
  const offsetToMonday = (day + 6) % 7;
  return shiftDateByDays(date, -offsetToMonday);
};

export const resolveReportPresetRange = (
  preset: ReportRangePreset,
  sourceDates: string[]
): { start: string; end: string } => {
  if (sourceDates.length === 0) {
    return { start: "", end: "" };
  }

  const first = sourceDates[0];
  const last = sourceDates[sourceDates.length - 1];
  const anchor = parseLocalDate(last) ?? new Date();

  switch (preset) {
    case "all_dates":
      return { start: first, end: last };
    case "last_7_days":
      return {
        start: formatDateInput(shiftDateByDays(anchor, -6)),
        end: formatDateInput(anchor),
      };
    case "last_14_days":
      return {
        start: formatDateInput(shiftDateByDays(anchor, -13)),
        end: formatDateInput(anchor),
      };
    case "last_30_days":
      return {
        start: formatDateInput(shiftDateByDays(anchor, -29)),
        end: formatDateInput(anchor),
      };
    case "this_week":
      return {
        start: formatDateInput(mondayOfWeek(anchor)),
        end: formatDateInput(anchor),
      };
    case "last_week": {
      const thisWeekStart = mondayOfWeek(anchor);
      const lastWeekEnd = shiftDateByDays(thisWeekStart, -1);
      const lastWeekStart = shiftDateByDays(lastWeekEnd, -6);
      return {
        start: formatDateInput(lastWeekStart),
        end: formatDateInput(lastWeekEnd),
      };
    }
    case "last_4_weeks":
      return {
        start: formatDateInput(shiftDateByDays(anchor, -27)),
        end: formatDateInput(anchor),
      };
    case "last_8_weeks":
      return {
        start: formatDateInput(shiftDateByDays(anchor, -55)),
        end: formatDateInput(anchor),
      };
    case "this_month":
      return {
        start: formatDateInput(firstDayOfMonth(anchor)),
        end: formatDateInput(anchor),
      };
    case "last_month": {
      const currentMonthStart = firstDayOfMonth(anchor);
      const lastMonthEnd = shiftDateByDays(currentMonthStart, -1);
      const lastMonthStart = firstDayOfMonth(lastMonthEnd);
      return {
        start: formatDateInput(lastMonthStart),
        end: formatDateInput(lastMonthEnd),
      };
    }
    case "summer_to_date": {
      let year = anchor.getFullYear();
      const thisYearSummerStart = new Date(year, 5, 1);
      if (anchor < thisYearSummerStart) {
        year -= 1;
      }
      return {
        start: formatDateInput(new Date(year, 5, 1)),
        end: formatDateInput(anchor),
      };
    }
    case "last_12_sessions": {
      const windowDates = sourceDates.slice(-12);
      return {
        start: windowDates[0] ?? first,
        end: windowDates[windowDates.length - 1] ?? last,
      };
    }
    case "custom":
      return { start: first, end: last };
    default:
      return { start: first, end: last };
  }
};

export const resolveTablePresetRange = (preset: TableRangePreset): { start: string; end: string } => {
  const anchor = new Date();
  switch (preset) {
    case "all_dates":
      return { start: "", end: "" };
    case "this_week":
      return {
        start: formatDateInput(mondayOfWeek(anchor)),
        end: formatDateInput(anchor),
      };
    case "last_week": {
      const thisWeekStart = mondayOfWeek(anchor);
      const lastWeekEnd = shiftDateByDays(thisWeekStart, -1);
      const lastWeekStart = shiftDateByDays(lastWeekEnd, -6);
      return { start: formatDateInput(lastWeekStart), end: formatDateInput(lastWeekEnd) };
    }
    case "last_14_days":
      return { start: formatDateInput(shiftDateByDays(anchor, -13)), end: formatDateInput(anchor) };
    case "last_30_days":
      return { start: formatDateInput(shiftDateByDays(anchor, -29)), end: formatDateInput(anchor) };
    case "last_8_weeks":
      return { start: formatDateInput(shiftDateByDays(anchor, -55)), end: formatDateInput(anchor) };
  }
};

export const formatMonthDay = (value: string): string => {
  const parsed = parseLocalDate(value);
  if (!parsed) return value;
  return `${parsed.getMonth() + 1}/${parsed.getDate()}`;
};

export const formatDateLabel = (value: string): string => {
  const parsed = parseLocalDate(value);
  if (!parsed) return value;
  return parsed.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

export const ATTENDANCE_FIRST_NAME_ALIAS_GROUPS = [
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

export const ATTENDANCE_FIRST_NAME_ALIAS_LOOKUP: Record<string, string> =
  ATTENDANCE_FIRST_NAME_ALIAS_GROUPS.reduce<Record<string, string>>((acc, group) => {
    const canonical = group[0];
    group.forEach((value) => {
      acc[value] = canonical;
    });
    return acc;
  }, {});

export const normalizeAttendanceNameToken = (value: string): string =>
  value.trim().toLowerCase().replace(/[^a-z]/g, "");

export const normalizeAttendanceFirstNameAliasKey = (value: string): string => {
  const token = normalizeAttendanceNameToken(value);
  if (!token) return "";
  return ATTENDANCE_FIRST_NAME_ALIAS_LOOKUP[token] ?? token;
};

export const areAttendanceNamesEquivalent = (
  firstA: string,
  lastA: string,
  firstB: string,
  lastB: string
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

export const findSheetAthleteIdForCheckin = (
  sheet: AttendanceSheet,
  team: Team,
  checkin: AttendanceCheckin
): string | null => {
  if (checkin.athleteId) {
    const byId = sheet.athletes.find((athlete) => athlete.id === checkin.athleteId);
    if (byId) return byId.id;
  }

  const byUid = sheet.athletes.find(
    (athlete) => athlete.level === team && athlete.uid === checkin.uid
  );
  if (byUid) return byUid.id;

  const first = (checkin.firstName ?? "").trim().toLowerCase();
  const last = (checkin.lastName ?? "").trim().toLowerCase();
  if (!first && !last) return null;

  const byName = sheet.athletes.find(
    (athlete) =>
      athlete.level === team &&
      athlete.firstName.trim().toLowerCase() === first &&
      athlete.lastName.trim().toLowerCase() === last
  );
  if (byName) return byName.id;
  const byAlias = sheet.athletes.find(
    (athlete) =>
      athlete.level === team &&
      areAttendanceNamesEquivalent(
        athlete.firstName,
        athlete.lastName,
        checkin.firstName ?? "",
        checkin.lastName ?? ""
      )
  );
  return byAlias?.id ?? null;
};

export const applyPendingCheckinsToSheet = (
  sheet: AttendanceSheet,
  team: Team,
  checkins: AttendanceCheckin[]
): AttendanceSheet => {
  const pendingRows = checkins.filter((row) => row.status === "pending");
  if (pendingRows.length === 0) return sheet;

  const nextRecords = { ...sheet.records };
  const nextSessionSelections = { ...sheet.sessionSelections };
  let changed = false;
  pendingRows.forEach((checkin) => {
    const athleteId = findSheetAthleteIdForCheckin(sheet, team, checkin);
    if (!athleteId) return;
    const row = { ...(nextRecords[athleteId] ?? {}) };
    if (row[checkin.date] !== true) {
      row[checkin.date] = true;
      nextRecords[athleteId] = row;
      changed = true;
    }
    const sessionsForDate = sheet.sessionsByDate?.[checkin.date] ?? [];
    if (sessionsForDate.length === 0) return;
    const selectedSessionKey =
      checkin.sessionKey && sessionsForDate.some((session) => session.key === checkin.sessionKey)
        ? checkin.sessionKey
        : sessionsForDate[0].key;
    const selectionRow = { ...(nextSessionSelections[athleteId] ?? {}) };
    if (selectionRow[checkin.date] !== selectedSessionKey) {
      selectionRow[checkin.date] = selectedSessionKey;
      nextSessionSelections[athleteId] = selectionRow;
      changed = true;
    }
  });

  if (!changed) return sheet;
  return {
    ...sheet,
    records: nextRecords,
    sessionSelections: nextSessionSelections,
  };
};

export const SESSION_COLOR_STYLES = [
  {
    badge: "border-v2-danger-700 bg-v2-danger-900/60 text-v2-danger-300",
    active: "border-rose-600 bg-rose-500 text-v2-ink-50",
    idle: "border-v2-danger-700 bg-v2-surface-900 text-v2-danger-300 hover:bg-v2-danger-900/40",
  },
  {
    badge: "border-v2-info-600 bg-v2-info-900/60 text-v2-info-300",
    active: "border-blue-600 bg-blue-500 text-v2-ink-50",
    idle: "border-v2-info-600 bg-v2-surface-900 text-v2-info-300 hover:bg-v2-info-900/30",
  },
  {
    badge: "border-v2-success-700 bg-v2-success-900/60 text-v2-success-300",
    active: "border-emerald-600 bg-emerald-500 text-v2-ink-50",
    idle: "border-v2-success-700 bg-v2-surface-900 text-v2-success-300 hover:bg-v2-success-900/30",
  },
  {
    badge: "border-v2-warn-600 bg-v2-warn-900/60 text-v2-warn-300",
    active: "border-amber-600 bg-amber-500 text-v2-ink-50",
    idle: "border-v2-warn-600 bg-v2-surface-900 text-v2-warn-300 hover:bg-v2-warn-900/30",
  },
] as const;

export const getSessionColorStyle = (index: number) =>
  SESSION_COLOR_STYLES[index % SESSION_COLOR_STYLES.length];

export const resolveAthleteSessionKeyForDate = (
  sheet: AttendanceSheet,
  athleteId: string,
  date: string
): string | null => {
  const sessionsForDate = sheet.sessionsByDate?.[date] ?? [];
  if (sessionsForDate.length === 0) return null;
  const explicit = sheet.sessionSelections?.[athleteId]?.[date];
  if (explicit && sessionsForDate.some((session) => session.key === explicit)) {
    return explicit;
  }
  return sheet.records[athleteId]?.[date] ? sessionsForDate[0].key : null;
};

export const resolveSessionLabelForDateKey = (
  sheet: AttendanceSheet,
  date: string,
  sessionKey?: string | null
): string => {
  if (!sessionKey) return "Session";
  return (
    sheet.sessionsByDate?.[date]?.find((session) => session.key === sessionKey)?.label ??
    "Session"
  );
};

export const buildSessionMixLabel = (countsByLabel: Record<string, number>): string => {
  const entries = Object.entries(countsByLabel).filter(([, count]) => count > 0);
  if (entries.length === 0) return "None";
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([label, count]) => `${label}: ${count}`)
    .join(" | ");
};

export const getWeekStartKey = (value: string): string => {
  const parsed = parseLocalDate(value);
  if (!parsed) return value;
  const day = parsed.getDay();
  const offsetToMonday = (day + 6) % 7;
  parsed.setDate(parsed.getDate() - offsetToMonday);
  return formatDateInput(parsed);
};

export const getWeekLabel = (weekStart: string): string => {
  const parsed = parseLocalDate(weekStart);
  if (!parsed) return weekStart;
  const end = new Date(parsed);
  end.setDate(parsed.getDate() + 6);
  return `${formatMonthDay(weekStart)}-${end.getMonth() + 1}/${end.getDate()}`;
};

export const percentFromCounts = (attended: number, total: number): number => {
  if (total <= 0) return 0;
  return Number(((attended / total) * 100).toFixed(1));
};

export const tierFromPercent = (pct: number): AttendanceTier => {
  if (pct >= HIGH_ATTENDANCE_THRESHOLD) return "high";
  if (pct < LOW_ATTENDANCE_THRESHOLD) return "low";
  return "watch";
};

export const tierBadgeClass = (tier: AttendanceTier): string => {
  if (tier === "high") return "bg-v2-success-900/60 text-v2-success-300";
  if (tier === "low") return "bg-v2-danger-900/60 text-v2-danger-300";
  return "bg-v2-warn-900/60 text-v2-warn-300";
};

export const tierLabel = (tier: AttendanceTier): string => {
  if (tier === "high") return "High";
  if (tier === "low") return "At Risk";
  return "Watch";
};

export const weekCellClass = (pct: number): string => {
  if (pct >= HIGH_ATTENDANCE_THRESHOLD) return "bg-v2-success-900/30 text-v2-success-300";
  if (pct < LOW_ATTENDANCE_THRESHOLD) return "bg-v2-danger-900/40 text-v2-danger-300";
  return "bg-v2-warn-900/30 text-v2-warn-300";
};

export const csvEscape = (value: string | number): string => {
  const text = String(value ?? "");
  if (text.includes(",") || text.includes("\"") || text.includes("\n")) {
    return `"${text.replace(/"/g, "\"\"")}"`;
  }
  return text;
};

export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const downloadBlob = (filename: string, content: string, type: string) => {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const drawRoundedRect = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) => {
  const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
};

export const exportCanvasPng = (canvas: HTMLCanvasElement, filename: string) => {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, "image/png");
};

export const loadImage = (src: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${src}`));
    img.src = src;
  });

export const loadImageMaybe = async (src: string): Promise<HTMLImageElement | null> => {
  try {
    return await loadImage(src);
  } catch {
    return null;
  }
};

export const DEFAULT_ATTENDANCE_SESSIONS = buildDefaultAttendanceSessions();

export const defaultSessionLabelForIndex = (index: number): string =>
  DEFAULT_ATTENDANCE_SESSIONS[index]?.label ?? `Session ${index + 1}`;

export const cloneDefaultDateSessions = (): AttendanceSession[] =>
  DEFAULT_ATTENDANCE_SESSIONS
    .slice(0, 1)
    .map((session) => ({ ...session }));

export const sanitizeSessionLabel = (value: string, fallback: string): string => {
  const trimmed = value.trim().slice(0, 60);
  return trimmed || fallback;
};

export const nextDateSessionKey = (sessions: AttendanceSession[]): string => {
  let index = sessions.length + 1;
  while (sessions.some((session) => session.key === `session-${index}`)) {
    index += 1;
  }
  return `session-${index}`;
};

export const dateHasAnyLockedSession = (sheet: AttendanceSheet, date: string): boolean =>
  Object.values(sheet.sessionLocks?.[date] ?? {}).some((value) => value === true);

export const formatLastWorkout = (timestamp?: number): { text: string; isRecent: boolean } => {
  if (!timestamp) return { text: "—", isRecent: false };
  
  const now = Date.now();
  const dayInMs = 24 * 60 * 60 * 1000;
  const diff = now - timestamp;
  
  // Today
  if (diff < dayInMs) {
    return { text: "Today", isRecent: true };
  }
  
  // Yesterday
  if (diff < 2 * dayInMs) {
    return { text: "Yesterday", isRecent: true };
  }
  
  // Within last 7 days
  if (diff < 7 * dayInMs) {
    const daysAgo = Math.floor(diff / dayInMs);
    return { text: `${daysAgo}d Ago`, isRecent: true };
  }
  
  // Older - show date
  const date = new Date(timestamp);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return { text: `${month}/${day}`, isRecent: false };
};

export type TeamMap<T> = Record<Team, T>;

export const buildTeamMap = <T,>(builder: (team: Team) => T): TeamMap<T> =>
  ALL_TEAMS.reduce((acc, team) => {
    acc[team] = builder(team);
    return acc;
  }, {} as TeamMap<T>);

export const isMobileDevice = (): boolean => {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /android|webos|iphone|ipad|ipod|blackberry|iemobile|opera mini/i.test(
    ua.toLowerCase()
  );
};

export const DEFAULT_TEAM: Team = FALLBACK_TEAMS[0] ?? ALL_TEAMS[0] ?? "football-varsity";
