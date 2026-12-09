import { describe, expect, it } from "vitest";
import { buildAthleteReportHtml } from "../athleteReport";
import type { Profile, ReportSettings, SessionRecord } from "../db";
import {
  brandedFooterHtml,
  brandedHeaderHtml,
  escapeHtml,
  pageSizeCss,
} from "../reportHtml";

const baseSettings: ReportSettings = {
  schoolName: "Purchase Line High School",
  programName: "Dragons Strength & Conditioning",
  coachName: "Coach Engle",
  footerNote: "Confidential Athlete Progress Report",
  logoUrl: "https://example.com/logo.png",
  defaultRangePreset: "last30",
  pageSize: "letter",
};

const baseProfile: Profile = {
  uid: "ath-1",
  firstName: "Alex",
  lastName: "Rivera",
  team: "football-varsity",
  unit: "lb",
  graduationYear: 2027,
  tm: { bench: 205, squat: 285, deadlift: 335 },
  createdAt: Date.UTC(2026, 0, 10),
};

const sampleSessions: SessionRecord[] = [
  {
    id: "s-3",
    uid: "ath-1",
    lift: "bench",
    week: 3,
    cycle: 2,
    tm: 205,
    unit: "lb",
    warmups: [],
    work: [],
    amrap: { weight: 195, reps: 6 },
    est1rm: 234.0,
    pr: true,
    createdAt: Date.UTC(2026, 2, 15),
  },
  {
    id: "s-2",
    uid: "ath-1",
    lift: "bench",
    week: 1,
    cycle: 1,
    tm: 195,
    unit: "lb",
    warmups: [],
    work: [],
    amrap: { weight: 165, reps: 9 },
    est1rm: 214.4,
    pr: false,
    createdAt: Date.UTC(2026, 0, 15),
  },
  {
    id: "s-1",
    uid: "ath-1",
    lift: "squat",
    week: 1,
    cycle: 1,
    tm: 285,
    unit: "lb",
    warmups: [],
    work: [],
    amrap: { weight: 240, reps: 7 },
    est1rm: 295.9,
    pr: true,
    createdAt: Date.UTC(2026, 1, 10),
  },
];

describe("reportHtml helpers", () => {
  it("escapes all HTML special characters", () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;"
    );
  });

  it("maps pageSize to CSS @page sizes", () => {
    expect(pageSizeCss({ ...baseSettings, pageSize: "letter" })).toBe("letter");
    expect(pageSizeCss({ ...baseSettings, pageSize: "a4" })).toBe("A4");
  });

  it("renders branded header and footer while escaping values", () => {
    const header = brandedHeaderHtml({
      ...baseSettings,
      schoolName: "A & B <High>",
      coachName: "",
    });
    expect(header).toContain("A &amp; B &lt;High&gt;");
    expect(header).not.toContain("brand-coach");
    expect(header).toContain('src="https://example.com/logo.png"');

    expect(brandedFooterHtml(baseSettings)).toContain(
      "Confidential Athlete Progress Report"
    );
    expect(brandedFooterHtml({ ...baseSettings, footerNote: "" })).toBe("");
  });
});

describe("buildAthleteReportHtml", () => {
  it("renders athlete metrics, SVG charts, PR table, attendance, and escapes unsafe input", () => {
    const html = buildAthleteReportHtml({
      profile: {
        ...baseProfile,
        firstName: 'Alex <img src=x onerror="1">',
      },
      sessions: sampleSessions,
      attendance: {
        present: 18,
        total: 20,
        dates: [{ date: "2026-03-15", present: true }],
      },
      settings: baseSettings,
      narrative: {
        headline: "{{NAME}} is surging on bench",
        summary: "{{NAME}} added 19.6 lb to bench est. 1RM <this cycle>.",
        highlights: ["Bench est. 1RM hit 234 lb (PR)"],
        nextCycleFocus: ["Add 5 lb to bench TM next cycle"],
        includeInReport: true,
      },
    });

    // XSS protection: raw tags never appear unescaped
    expect(html).not.toContain('<img src=x onerror="1">');
    expect(html).not.toContain("<this cycle>");
    expect(html).toContain("&lt;this cycle&gt;");

    // Attendance summary & PR table
    expect(html).toContain("18 / 20 (90%)");
    expect(html).toContain("<h2>Personal Records</h2>");

    // Bench has 2 sessions => SVG chart + full-page chart; Squat has 1 => empty chart notice
    expect(html).toContain('id="grad-bench"');
    expect(html).not.toContain('id="grad-squat"');
    expect(html).toContain("Need at least 2 sessions to plot.");

    // Coach Summary with local {{NAME}} interpolation
    expect(html).toContain("<h2>Coach Summary</h2>");
    expect(html).not.toContain("{{NAME}}");
    expect(html).toContain("Bench est. 1RM hit 234 lb (PR)");
    expect(html).toContain("Add 5 lb to bench TM next cycle");
  });

  it("omits Coach Summary when includeInReport is false", () => {
    const html = buildAthleteReportHtml({
      profile: baseProfile,
      sessions: sampleSessions,
      attendance: null,
      settings: baseSettings,
      narrative: {
        headline: "Hidden draft",
        summary: "Should not print.",
        highlights: [],
        nextCycleFocus: [],
        includeInReport: false,
      },
    });

    expect(html).not.toContain("<h2>Coach Summary</h2>");
    expect(html).not.toContain("Hidden draft");
    expect(html).toContain("No attendance data.");
  });
});
