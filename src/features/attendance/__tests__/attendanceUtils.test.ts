import { describe, expect, it } from "vitest";
import {
  areAttendanceNamesEquivalent,
  buildDuplicatePairKey,
  buildSessionMixLabel,
  csvEscape,
  percentFromCounts,
  tierFromPercent,
} from "../attendanceUtils";

describe("Attendance utilities (src/features/attendance/attendanceUtils.ts)", () => {
  it("normalizes symmetric duplicate pair keys", () => {
    expect(buildDuplicatePairKey("b-id", "a-id")).toBe("a-id__b-id");
    expect(buildDuplicatePairKey("a-id", "b-id")).toBe("a-id__b-id");
    expect(buildDuplicatePairKey("same", "same")).toBe("same__same");
  });

  it("matches equivalent athlete nicknames and first-name aliases", () => {
    expect(areAttendanceNamesEquivalent("Mike", "Smith", "Michael", "Smith")).toBe(true);
    expect(areAttendanceNamesEquivalent("Nick", "Engle", "Nicholas", "Engle")).toBe(true);
    expect(areAttendanceNamesEquivalent("Nick", "Engle", "Nick", "Jones")).toBe(false);
  });

  it("computes attendance percentages and tiers accurately", () => {
    expect(percentFromCounts(9, 10)).toBe(90);
    expect(percentFromCounts(0, 0)).toBe(0);
    expect(tierFromPercent(90)).toBe("high");
    expect(tierFromPercent(75)).toBe("watch");
    expect(tierFromPercent(65)).toBe("low");
  });

  it("escapes CSV fields with quotes, commas, and newlines", () => {
    expect(csvEscape("Plain")).toBe("Plain");
    expect(csvEscape('Smith, "Jr"')).toBe('"Smith, ""Jr"""');
    expect(csvEscape("Line 1\nLine 2")).toBe('"Line 1\nLine 2"');
  });

  it("builds readable session mix summaries", () => {
    expect(buildSessionMixLabel({ Morning: 12, Afternoon: 4, Evening: 0 })).toBe(
      "Morning: 12 | Afternoon: 4"
    );
    expect(buildSessionMixLabel({})).toBe("None");
  });
});
