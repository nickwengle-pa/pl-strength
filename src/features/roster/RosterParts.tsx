import React, { useMemo } from "react";
import type { Profile, RosterEntry, Team } from "../../lib/db";

// Teams an athlete graduated from or left (moving up to varsity is not
// leaving: they are simply on the varsity roster now).
export const goneTeamsOf = (row: RosterEntry | null | undefined): Team[] =>
  Object.entries(row?.inactiveTeams ?? {})
    .filter(([, info]) => info?.reason !== "movedUp")
    .map(([team]) => team as Team);

export const LIFT_KEYS = ["bench", "squat", "deadlift"] as const;
export type LiftKey = (typeof LIFT_KEYS)[number];
export type Week = 1 | 2 | 3;

export const emptyTmDraft = (): Record<LiftKey, string> => ({
  bench: "",
  squat: "",
  deadlift: "",
});

export const emptyLiftWeekDraft = (): Record<LiftKey, Week> => ({
  bench: 1,
  squat: 1,
  deadlift: 1,
});

export const hasLiftWeekMap = (profile: Profile | null): boolean =>
  Boolean(profile?.liftWeeks && Object.keys(profile.liftWeeks).length > 0);

export const resolveLiftWeek = (profile: Profile | null, lift: LiftKey): Week => {
  const direct = profile?.liftWeeks?.[lift];
  if (direct === 1 || direct === 2 || direct === 3) return direct;
  if (!hasLiftWeekMap(profile)) {
    const fallback = profile?.currentWeek;
    if (fallback === 1 || fallback === 2 || fallback === 3) return fallback;
  }
  return 1;
};

export const formatWeight = (value: number): string => {
  if (!Number.isFinite(value)) return "-";
  return Number.isInteger(value) ? value.toString() : value.toFixed(1);
};

export const formatTimeAgo = (timestamp: number): string => {
  const now = Date.now();
  const diff = now - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);

  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  return new Date(timestamp).toLocaleDateString();
};

export const toLocalDateKey = (timestamp: number): string => {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export const normalizeRoles = (roles?: string[] | null): string[] =>
  Array.from(
    new Set(
      (roles ?? [])
        .map((value) => (typeof value === "string" ? value.trim().toLowerCase() : ""))
        .filter(Boolean)
    )
  );

type RoleBadgesProps = {
  roles?: string[] | null;
};

export function RoleBadges({ roles }: RoleBadgesProps) {
  const normalized = normalizeRoles(roles);
  if (!normalized.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {normalized.map((role) => {
        const label = role === "admin" ? "Admin" : role === "coach" ? "Coach" : role;
        const pillClass =
          role === "admin"
            ? "border border-purple-500/40 bg-purple-500/10 text-purple-300"
            : role === "coach"
            ? "border border-v2-info-600/50 bg-v2-info-600/10 text-v2-info-300"
            : "border border-v2-surface-700 bg-v2-surface-800 text-v2-ink-300";
        return (
          <span
            key={role}
            className={`rounded-v2-sm px-2 py-0.5 text-[10px] font-v2-heading font-semibold uppercase tracking-[0.18em] ${pillClass}`}
          >
            {label}
          </span>
        );
      })}
    </div>
  );
}

// V2 Section label with accent line
export function V2SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <div className="h-px w-5 bg-v2-info-600" />
      <span className="font-v2-heading text-v2-xs uppercase tracking-[0.22em] text-v2-info-300 font-semibold">
        {children}
      </span>
    </div>
  );
}

// Month-grid calendar of attendance dates. Each session date is colored
// green (present) or red (missed); days with no session render as a faint gap.
export function AttendanceCalendar({
  dates,
}: {
  dates: { date: string; present: boolean }[];
}) {
  type MonthCell = {
    key: string;
    year: number;
    month: number;
    label: string;
    map: Map<string, boolean>;
  };
  const months: MonthCell[] = useMemo(() => {
    const byMonth = new Map<string, MonthCell>();
    for (const entry of dates) {
      const [yStr, mStr, dStr] = entry.date.split("-");
      const year = Number(yStr);
      const month = Number(mStr) - 1;
      if (!Number.isFinite(year) || !Number.isFinite(month)) continue;
      const key = `${year}-${String(month).padStart(2, "0")}`;
      let bucket = byMonth.get(key);
      if (!bucket) {
        const label = new Date(year, month, 1).toLocaleDateString("en-US", {
          month: "long",
          year: "numeric",
        });
        bucket = { key, year, month, label, map: new Map() };
        byMonth.set(key, bucket);
      }
      bucket.map.set(dStr, entry.present);
    }
    return Array.from(byMonth.values()).sort((a, b) => {
      if (a.year !== b.year) return a.year - b.year;
      return a.month - b.month;
    });
  }, [dates]);

  if (months.length === 0) return null;

  const weekdayLabels = ["S", "M", "T", "W", "T", "F", "S"];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
      {months.map((m) => {
        const firstDayOfWeek = new Date(m.year, m.month, 1).getDay();
        const daysInMonth = new Date(m.year, m.month + 1, 0).getDate();
        const cells: Array<{ day: number | null; present: boolean | null }> = [];
        for (let i = 0; i < firstDayOfWeek; i += 1) {
          cells.push({ day: null, present: null });
        }
        for (let day = 1; day <= daysInMonth; day += 1) {
          const key = String(day).padStart(2, "0");
          const present = m.map.has(key) ? (m.map.get(key) ?? null) : null;
          cells.push({ day, present });
        }
        // pad to full weeks
        while (cells.length % 7 !== 0) {
          cells.push({ day: null, present: null });
        }
        return (
          <div
            key={m.key}
            className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 p-1.5 inline-block"
          >
            <div className="font-v2-heading uppercase tracking-[0.14em] text-[9px] text-v2-ink-300 font-semibold mb-1">
              {m.label}
            </div>
            <div className="grid grid-cols-7 gap-px text-center" style={{ width: "max-content" }}>
              {weekdayLabels.map((label, idx) => (
                <div
                  key={`wd-${idx}`}
                  className="font-v2-mono tabular-nums text-[7px] uppercase tracking-[0.1em] text-v2-ink-500 w-4"
                >
                  {label}
                </div>
              ))}
              {cells.map((cell, idx) => {
                if (cell.day === null) {
                  return <div key={`p-${idx}`} className="w-4 h-4" />;
                }
                const base =
                  "w-4 h-4 flex items-center justify-center rounded-sm font-v2-mono tabular-nums text-[8px] font-semibold border";
                let cls: string;
                if (cell.present === true) {
                  cls = "bg-v2-success-600/25 text-v2-success-300 border-v2-success-600/50";
                } else if (cell.present === false) {
                  cls = "bg-v2-danger-600/20 text-v2-danger-300 border-v2-danger-600/50";
                } else {
                  cls = "bg-v2-surface-900 text-v2-ink-600 border-v2-surface-800";
                }
                return (
                  <div key={`d-${m.key}-${cell.day}`} className={`${base} ${cls}`}>
                    {cell.day}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
