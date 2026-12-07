import React from "react";
import type { SeasonEntry } from "../lib/season";
import type { SeasonView } from "../lib/useSeason";

type Props = {
  season: SeasonEntry | null;
  view: SeasonView;
  onChange: (view: SeasonView) => void;
  className?: string;
};

/** "2027 season | All time". Renders nothing for a team with no season. */
export default function SeasonSwitch({ season, view, onChange, className }: Props) {
  if (!season) return null;
  const option = (value: SeasonView, label: string) => {
    const active = view === value;
    return (
      <button
        type="button"
        aria-pressed={active}
        onClick={() => onChange(value)}
        className={[
          "min-h-touch px-3 font-v2-heading text-[11px] uppercase tracking-[0.18em] transition duration-v2-quick focus:outline-none focus-visible:ring-2 focus-visible:ring-v2-accent-500",
          active
            ? "bg-v2-accent-700 text-white"
            : "bg-v2-surface-900 text-v2-ink-300 hover:bg-v2-surface-800 hover:text-v2-ink-50",
        ].join(" ")}
      >
        {label}
      </button>
    );
  };
  return (
    <div
      role="group"
      aria-label="Which lifts to show"
      className={[
        "inline-flex overflow-hidden rounded-v2-sm border border-v2-surface-700 print:hidden",
        className ?? "",
      ].join(" ")}
    >
      {option("season", `${season.label} season`)}
      {option("all", "All time")}
    </div>
  );
}
