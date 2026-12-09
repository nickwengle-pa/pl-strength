import { describe, expect, it } from "vitest";
import { defaultEquipment, normalizeEquipment } from "../db/equipment";
import {
  parseCustomQuote,
  parseExerciseLibraryItems,
  parseFeaturedQuote,
  parseProgramOutline,
  parseReportSettings,
} from "../db/schemas";

describe("Zod Firestore boundary parsers (src/lib/db/schemas.ts)", () => {
  it("parses valid report settings and falls back safely on corrupt fields", () => {
    const valid = parseReportSettings(
      {
        schoolName: "  Purchase Line  ",
        programName: "Dragons Strength",
        coachName: "Coach Engle",
        logoUrl: "https://example.com/logo.png",
        footerNote: "Go Dragons",
        defaultRangePreset: "season",
        pageSize: "a4",
        updatedAt: { toMillis: () => 1700000000000 },
        updatedBy: "coach-1",
      },
      "football-varsity"
    );
    expect(valid).toEqual({
      schoolName: "Purchase Line",
      programName: "Dragons Strength",
      coachName: "Coach Engle",
      logoUrl: "https://example.com/logo.png",
      footerNote: "Go Dragons",
      defaultRangePreset: "season",
      pageSize: "a4",
      updatedAt: 1700000000000,
      updatedBy: "coach-1",
    });

    const corrupt = parseReportSettings(
      {
        schoolName: 12345,
        programName: "",
        defaultRangePreset: "not-a-preset",
        pageSize: "tabloid",
        updatedAt: "bad-timestamp",
        updatedBy: 999,
      },
      "football-varsity"
    );
    expect(corrupt.programName).toBe("Football - Varsity");
    expect(corrupt.defaultRangePreset).toBe("last30");
    expect(corrupt.pageSize).toBe("letter");
    expect(corrupt.updatedAt).toBeUndefined();
    expect(corrupt.updatedBy).toBeNull();

    expect(parseReportSettings(null, "football-junior-high").programName).toBe(
      "Football - Junior High"
    );
  });

  it("validates and deduplicates exercise library items", () => {
    const items = parseExerciseLibraryItems([
      { name: "  Back Squat ", url: " https://youtu.be/abc " },
      { name: "back squat", url: "https://youtu.be/duplicate" },
      { name: "", url: "https://youtu.be/missing-name" },
      { name: "Bench Press", url: "" },
      "not-an-object",
      null,
      { name: "RDL", url: "https://youtu.be/rdl" },
    ]);
    expect(items).toEqual([
      { name: "Back Squat", url: "https://youtu.be/abc" },
      { name: "RDL", url: "https://youtu.be/rdl" },
    ]);
    expect(parseExerciseLibraryItems("bad")).toEqual([]);
  });

  it("parses program outlines while preserving legacy passthrough fields", () => {
    const outline = parseProgramOutline({
      turfWarmup: ["A-Skip", "High Knees"],
      benchAccessory: [{ name: "DB Row", prescription: "3x10" }],
      legacyCustomField: "keep-me",
    });
    expect(outline).toMatchObject({
      turfWarmup: ["A-Skip", "High Knees"],
      benchAccessory: [{ name: "DB Row", prescription: "3x10" }],
      legacyCustomField: "keep-me",
    });
    expect(parseProgramOutline(null)).toBeNull();
    expect(parseProgramOutline(["not-an-object"])).toBeNull();
  });

  it("parses custom quotes and featured quotes safely", () => {
    const dt = new Date("2026-03-01T12:00:00Z");
    const quote = parseCustomQuote("q1", {
      text: "Hard work beats talent",
      author: "  ",
      createdAt: { toDate: () => dt },
      createdBy: "coach-uid",
    });
    expect(quote).toEqual({
      id: "q1",
      text: "Hard work beats talent",
      author: "Unknown",
      createdAt: dt,
      createdBy: "coach-uid",
    });

    expect(
      parseFeaturedQuote(
        { text: "Today's quote", author: "Coach", date: "2026-12-09", setBy: "u1" },
        "2026-12-09"
      )
    ).toEqual({
      text: "Today's quote",
      author: "Coach",
      date: "2026-12-09",
      setBy: "u1",
    });

    expect(
      parseFeaturedQuote(
        { text: "Yesterday's quote", author: "Coach", date: "2026-12-08" },
        "2026-12-09"
      )
    ).toBeNull();
  });

  it("normalizes bar and plate equipment settings safely", () => {
    const defaults = defaultEquipment();
    expect(defaults.plates.lb[0]).toBe(45);
    expect(defaults.activeBarId.lb).toBe("bar-lb-standard-45");

    const normalized = normalizeEquipment({
      plates: { lb: [10, 45, 45, -5, Number.NaN], kg: [20, 5] },
      bars: {
        lb: [{ id: "custom-bar", label: "Trap Bar", weight: 55 }],
        kg: [],
      },
      activeBarId: { lb: "missing-id", kg: "missing-id" },
    });
    expect(normalized.plates.lb).toEqual([45, 10]);
    expect(normalized.bars.lb).toEqual([
      { id: "custom-bar", label: "Trap Bar", weight: 55 },
    ]);
    expect(normalized.activeBarId.lb).toBe("custom-bar");
    expect(normalized.activeBarId.kg).toBeNull();
  });
});
