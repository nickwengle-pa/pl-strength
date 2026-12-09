import { describe, expect, it } from "vitest";
import {
  buildAthleteEmail,
  defaultReportSettings,
  formatTeamLabel,
  getTeamGroupIds,
  normalizePasscodeDigits,
  normalizeTeam,
} from "../db";

describe("Team & identity domain helpers (db.ts)", () => {
  it("normalizes canonical and legacy team identifiers", () => {
    expect(normalizeTeam("football-varsity")).toBe("football-varsity");
    expect(normalizeTeam("  VARSITY ")).toBe("football-varsity");
    expect(normalizeTeam("fb varsity")).toBe("football-varsity");
    expect(normalizeTeam("jh")).toBe("football-junior-high");
    expect(normalizeTeam("girls bball jh")).toBe("girls-basketball-junior-high");
    expect(normalizeTeam("boys basketball varsity")).toBe("boys-basketball-varsity");
    expect(normalizeTeam("unknown-team")).toBeUndefined();
    expect(normalizeTeam(null)).toBeUndefined();
  });

  it("formats team labels with fallback", () => {
    expect(formatTeamLabel("football-varsity")).toBe("Football - Varsity");
    expect(formatTeamLabel("jh")).toBe("Football - Junior High");
    expect(formatTeamLabel(null)).toBe("Not Set");
    expect(formatTeamLabel("", "Unassigned")).toBe("Unassigned");
  });

  it("groups varsity and junior high teams by sport and program", () => {
    expect(getTeamGroupIds("football-varsity")).toEqual([
      "football-varsity",
      "football-junior-high",
    ]);
    expect(getTeamGroupIds("girls-basketball-junior-high")).toEqual([
      "girls-basketball-varsity",
      "girls-basketball-junior-high",
    ]);
    expect(getTeamGroupIds("boys-basketball-varsity")).toEqual([
      "boys-basketball-varsity",
      "boys-basketball-junior-high",
    ]);
  });

  it("normalizes 4-digit athlete passcodes", () => {
    expect(normalizePasscodeDigits("12-34-56")).toBe("1234");
    expect(normalizePasscodeDigits("a0b7c")).toBe("07");
    expect(normalizePasscodeDigits(" 4321 ")).toBe("4321");
  });

  it("builds canonical athlete login emails", () => {
    expect(buildAthleteEmail("Alex", "O'Connor-Jr.")).toBe("alexoconnorjr@pl.strength");
    expect(buildAthleteEmail("  Jordan ", " Smith 2 ")).toBe("jordansmith@pl.strength");
  });

  it("creates safe default report settings", () => {
    const defaults = defaultReportSettings("football-varsity");
    expect(defaults.pageSize).toBe("letter");
    expect(defaults.programName).toBe("Football - Varsity");
    expect(defaults.footerNote).toBe("Prepared by PL Strength.");
    expect(defaults.defaultRangePreset).toBe("last30");
  });
});
