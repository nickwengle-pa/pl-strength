import { collection, getDocs, orderBy, query, where, type Firestore } from "firebase/firestore";
import { normalizeSession, normalizeTeam, type SessionRecord, type Team } from "./db";
import { isIsoDate, localMidnightMs, sheetToGrid, type SeasonArchive, type SeasonEntry } from "./season";

export type SeasonWindow = { start: number | null; until: number };

// A rollover archives the original sheet, including dates that were carried
// into the next season. Its endDate is the last attendance date, which can
// precede a player's last logged workout.
export function archiveWindow(archive: SeasonArchive, entry?: SeasonEntry): SeasonWindow | null {
  const index = entry?.previous.findIndex((item) => item.archiveId === archive.id) ?? -1;
  const next = entry && index >= 0 ? entry.previous[index + 1] ?? entry : null;
  const dates = (Array.isArray(archive.sheet.dates) ? archive.sheet.dates : [])
    .filter(isIsoDate).sort() as string[];
  const first = archive.startDate ?? dates.find((date) => !next?.startDate || date < next.startDate);
  const last = archive.endDate ?? dates[dates.length - 1];
  const start = first ? localMidnightMs(first) : null;
  let until: number;
  if (next?.startDate) {
    until = entry && index === entry.previous.length - 1 ? entry.startMs : localMidnightMs(next.startDate);
  } else if (last) {
    const stop = new Date(localMidnightMs(last));
    stop.setDate(stop.getDate() + 1);
    until = stop.getTime();
  } else {
    return null;
  }
  if (!Number.isFinite(until) || (start !== null && start >= until)) return null;
  if (start === null && index !== 0) return null;
  return { start, until };
}

export function archivedAttendance(archive: SeasonArchive, range: SeasonWindow | null) {
  const sheet = archive.sheet;
  if (!range || !Array.isArray(sheet.dates)) return sheetToGrid(sheet);
  const dates = sheet.dates.filter((date: unknown) => {
    if (!isIsoDate(date)) return true;
    const time = localMidnightMs(date);
    return (range.start === null || time >= range.start) && time < range.until;
  });
  return sheetToGrid({ ...sheet, dates });
}

export function archivedAthleteUid(archive: SeasonArchive, rowId: string): string | null {
  const athletes = archive.sheet.athletes;
  if (!Array.isArray(athletes)) return null;
  const row = athletes.find((item) => String(item?.id) === rowId);
  return typeof row?.uid === "string" && row.uid.trim() && !row.uid.includes("/") ? row.uid.trim() : null;
}

export function belongsToArchive(data: { team?: unknown; movedFromTeam?: unknown }, team: Team) {
  // Junior-high sessions are retagged when the athlete moves to varsity.
  const source = data.movedFromTeam || data.team;
  return !source || normalizeTeam(source) === team;
}

export async function loadArchivedLifts(db: Firestore, uid: string, team: Team, range: SeasonWindow) {
  const col = collection(db, "athletes", uid, "sessions");
  // New entries use Firestore timestamps. Older imports may store epoch ms.
  // Bound both queries by the chosen season instead of truncating to the
  // latest 12/500 entries or downloading the athlete's entire history.
  const snapshots = await Promise.all([true, false].map((timestamps) => {
    const value = (ms: number) => timestamps ? new Date(ms) : ms;
    return getDocs(query(col,
      where("createdAt", ">=", value(range.start ?? 0)),
      where("createdAt", "<", value(range.until)),
      orderBy("createdAt", "desc")
    ));
  }));
  const results = new Map<string, SessionRecord>();
  for (const snapshot of snapshots) {
    for (const row of snapshot.docs) {
      const data = row.data();
      if (!belongsToArchive(data, team)) continue;
      const session = normalizeSession(data, { id: row.id, uid, source: "remote" });
      if (session.createdAt && session.createdAt >= (range.start ?? 0) && session.createdAt < range.until) {
        results.set(row.id, session);
      }
    }
  }
  return Array.from(results.values()).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}
