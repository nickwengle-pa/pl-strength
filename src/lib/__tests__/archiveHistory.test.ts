import { describe, expect, it } from "vitest";
import { archivedAthleteUid, archivedAttendance, archiveWindow, belongsToArchive } from "../archiveHistory";
import { localMidnightMs, type SeasonArchive, type SeasonEntry } from "../season";

const archive: SeasonArchive = {
  team: "football-junior-high", id: "fall-25", label: "2025",
  startDate: "2025-01-02", endDate: "2025-10-31",
  sheet: {
    athletes: [{ id: "r", firstName: "Alex", uid: "player" }, { id: "s", firstName: "Alex" }],
    dates: ["2025-01-01", "2025-03-12", "2025-10-31", "2026-01-01"],
    records: { r: { "2025-03-12": true, "2026-01-01": true } },
  },
};
const entry: SeasonEntry = {
  label: "2027", seasonId: "next", startDate: "2027-01-01", startMs: localMidnightMs("2027-01-01"),
  startedAtMs: 0, rolloverId: "next", previous: [
    { seasonId: null, archiveId: "fall-25", label: "2025", startDate: archive.startDate, endDate: archive.endDate },
    { seasonId: "fall-25", archiveId: "fall-26", label: "2026", startDate: "2026-01-01", endDate: "2026-11-01" },
  ],
};

describe("past season player history", () => {
  it("excludes carried attendance but allows lifts up to the next season, even after the final attendance day", () => {
    const window = archiveWindow(archive, entry);
    expect(window).toEqual({ start: localMidnightMs("2025-01-02"), until: localMidnightMs("2026-01-01") });
    const grid = archivedAttendance(archive, window);
    expect(grid.dates).toEqual(["2025-03-12", "2025-10-31"]);
    expect(grid.rows[0]).toMatchObject({ attended: 1, percent: 50, marks: [true, false] });
    expect(archive.sheet.dates).toHaveLength(4);
  });
  it("uses the current season start for the latest archive and an inclusive final day if config is missing", () => {
    expect(archiveWindow({ ...archive, id: "fall-26" }, entry)?.until).toBe(entry.startMs);
    expect(archiveWindow(archive)?.until).toBe(localMidnightMs("2025-11-01"));
    expect(archiveWindow({ ...archive, sheet: {}, startDate: null, endDate: null })).toBeNull();
  });
  it("never infers player identity just from matching names", () => {
    expect(archivedAthleteUid(archive, "r")).toBe("player");
    expect(archivedAthleteUid(archive, "s")).toBeNull();
  });
  it("finds moved players on their original team and keeps unrelated teams out", () => {
    const moved = { team: "football-varsity", movedFromTeam: "football-junior-high" };
    expect(belongsToArchive(moved, archive.team)).toBe(true);
    expect(belongsToArchive(moved, "football-varsity")).toBe(false);
    expect(belongsToArchive({ team: "boys-basketball-varsity" }, archive.team)).toBe(false);
    expect(belongsToArchive({}, archive.team)).toBe(true);
  });
});
