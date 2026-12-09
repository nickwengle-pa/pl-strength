import { z } from "zod";
import { toMillis } from "./client";
import { formatTeamLabel, type Team } from "./teams";

export const UnitSchema = z.enum(["lb", "kg"]);
export const LiftSchema = z.enum(["bench", "squat", "deadlift"]);
export const TeamSchema = z.enum([
  "football-varsity",
  "football-junior-high",
  "girls-basketball-varsity",
  "girls-basketball-junior-high",
  "boys-basketball-varsity",
  "boys-basketball-junior-high",
]);

export const ReportPageSizeSchema = z.enum(["letter", "a4"]);
export const ReportRangePresetSchema = z.enum(["last30", "last60", "season", "custom"]);

export const ReportSettingsInputSchema = z
  .object({
    schoolName: z.unknown().optional(),
    programName: z.unknown().optional(),
    coachName: z.unknown().optional(),
    logoUrl: z.unknown().optional(),
    footerNote: z.unknown().optional(),
    defaultRangePreset: z.unknown().optional(),
    pageSize: z.unknown().optional(),
    updatedAt: z.unknown().optional(),
    updatedBy: z.unknown().optional(),
  })
  .passthrough();

export type ReportPageSize = z.infer<typeof ReportPageSizeSchema>;
export type ReportRangePreset = z.infer<typeof ReportRangePresetSchema>;

export type ReportSettings = {
  schoolName: string;
  programName: string;
  coachName: string;
  logoUrl: string;
  footerNote: string;
  defaultRangePreset: ReportRangePreset;
  pageSize: ReportPageSize;
  updatedAt?: number;
  updatedBy?: string | null;
};

export const defaultReportSettings = (team?: Team | string | null): ReportSettings => ({
  schoolName: "",
  programName: team ? formatTeamLabel(team) : "PL Strength",
  coachName: "",
  logoUrl: "",
  footerNote: "Prepared by PL Strength.",
  defaultRangePreset: "last30",
  pageSize: "letter",
  updatedAt: undefined,
  updatedBy: null,
});

const cleanText = (value: unknown, maxLength: number): string =>
  typeof value === "string" ? value.trim().slice(0, maxLength) : "";

export function parseReportSettings(
  raw: unknown,
  team?: Team | string | null
): ReportSettings {
  const base = defaultReportSettings(team);
  const parsed = ReportSettingsInputSchema.safeParse(raw);
  if (!parsed.success) return base;
  const data = parsed.data;
  const preset = ReportRangePresetSchema.safeParse(data.defaultRangePreset);
  const pageSize = ReportPageSizeSchema.safeParse(data.pageSize);
  const updatedMs = toMillis(data.updatedAt);

  return {
    ...base,
    schoolName: cleanText(data.schoolName, 80),
    programName: cleanText(data.programName, 80) || base.programName,
    coachName: cleanText(data.coachName, 80),
    logoUrl: cleanText(data.logoUrl, 500),
    footerNote: cleanText(data.footerNote, 180) || base.footerNote,
    defaultRangePreset: preset.success ? preset.data : "last30",
    pageSize: pageSize.success ? pageSize.data : "letter",
    updatedAt: updatedMs || undefined,
    updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
  };
}

export const ExerciseLibraryItemSchema = z.object({
  name: z.string().trim().min(1),
  url: z.string().trim().min(1),
});

export type ExerciseLibraryItem = z.infer<typeof ExerciseLibraryItemSchema>;

export function parseExerciseLibraryItems(value: unknown): ExerciseLibraryItem[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: ExerciseLibraryItem[] = [];
  for (const entry of value) {
    const parsed = ExerciseLibraryItemSchema.safeParse(entry);
    if (!parsed.success) continue;
    const dedupeKey = parsed.data.name.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(parsed.data);
  }
  return normalized;
}

export const ProgramOutlineAccessorySchema = z
  .object({
    name: z.string().optional(),
    prescription: z.string().optional(),
  })
  .passthrough();

export const ProgramOutlineRecordSchema = z
  .object({
    turfWarmup: z.array(z.string()).optional(),
    hipMobility: z
      .object({
        note: z.string().optional(),
        url: z.string().optional(),
        embed: z.string().optional(),
      })
      .passthrough()
      .optional(),
    plyometrics: z.array(z.string()).optional(),
    plyoDays: z.array(z.string()).optional(),
    coreWarmup: z.array(z.string()).optional(),
    liftWeeks: z
      .array(
        z
          .object({
            week: z.string().optional(),
            days: z.array(z.string()).optional(),
          })
          .passthrough()
      )
      .optional(),
    deadliftAccessory: z.array(ProgramOutlineAccessorySchema).optional(),
    benchAccessory: z.array(ProgramOutlineAccessorySchema).optional(),
    squatAccessory: z.array(ProgramOutlineAccessorySchema).optional(),
    updatedAt: z.any().optional(),
    createdAt: z.any().optional(),
  })
  .passthrough();

export function parseProgramOutline(raw: unknown): z.infer<typeof ProgramOutlineRecordSchema> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = ProgramOutlineRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : (raw as z.infer<typeof ProgramOutlineRecordSchema>);
}

export const CustomQuoteDocSchema = z
  .object({
    text: z.unknown().optional(),
    author: z.unknown().optional(),
    createdAt: z.unknown().optional(),
    createdBy: z.unknown().optional(),
  })
  .passthrough();

export function parseCustomQuote(
  id: string,
  raw: unknown
): {
  id: string;
  text: string;
  author: string;
  createdAt?: Date;
  createdBy?: string;
} {
  const parsed = CustomQuoteDocSchema.safeParse(raw);
  const data = parsed.success ? parsed.data : {};
  const createdAtRaw = data.createdAt as { toDate?: unknown } | undefined;
  let createdAt: Date | undefined;
  if (createdAtRaw && typeof createdAtRaw.toDate === "function") {
    try {
      createdAt = (createdAtRaw.toDate as () => Date)();
    } catch {
      createdAt = undefined;
    }
  } else if (typeof data.createdAt === "number" && Number.isFinite(data.createdAt)) {
    createdAt = new Date(data.createdAt);
  }
  return {
    id,
    text: typeof data.text === "string" ? data.text : "",
    author: typeof data.author === "string" && data.author.trim() ? data.author : "Unknown",
    createdAt,
    createdBy: typeof data.createdBy === "string" ? data.createdBy : undefined,
  };
}

export const FeaturedQuoteDocSchema = z
  .object({
    text: z.unknown().optional(),
    author: z.unknown().optional(),
    date: z.string(),
    setBy: z.unknown().optional(),
  })
  .passthrough();

export function parseFeaturedQuote(
  raw: unknown,
  expectedDate: string
): {
  text: string;
  author: string;
  date: string;
  setBy?: string;
} | null {
  const parsed = FeaturedQuoteDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.date !== expectedDate) return null;
  const data = parsed.data;
  return {
    text: typeof data.text === "string" ? data.text : "",
    author: typeof data.author === "string" && data.author.trim() ? data.author : "Unknown",
    date: data.date,
    setBy: typeof data.setBy === "string" ? data.setBy : undefined,
  };
}

export const SessionSetSchema = z.object({
  pct: z.number().finite(),
  weight: z.number().finite(),
  reps: z.number().finite(),
  status: z.enum(["S", "F"]).optional(),
});
