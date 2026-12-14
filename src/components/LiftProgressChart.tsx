import React, { useEffect, useState } from "react";
import { recentSessions, type SessionRecord, type Team } from "../lib/db";
import { sinceSeason, useSeasonView } from "../lib/useSeason";
import SeasonSwitch from "./SeasonSwitch";
import { roundToPlate } from "../lib/tm";

type Lift = "bench" | "squat" | "deadlift";

type ChartDataPoint = {
  date: Date;
  est1rm: number;
  pr: boolean;
  week: number;
};

const LIFT_LABELS: Record<Lift, string> = {
  bench: "Bench Press",
  squat: "Back Squat",
  deadlift: "Deadlift",
};

const LIFT_COLORS: Record<Lift, { line: string; fill: string; pr: string }> = {
  bench: { line: "rgb(var(--blue-text))", fill: "rgb(var(--blue-tint))", pr: "rgb(var(--amber-text))" },
  squat: { line: "rgb(var(--green-text))", fill: "rgb(var(--green-tint))", pr: "rgb(var(--amber-text))" },
  deadlift: { line: "var(--varsity)", fill: "rgb(var(--red-tint))", pr: "rgb(var(--amber-text))" },
};

type Props = {
  lift: Lift;
  unit: "lb" | "kg";
  /** Only chart lifts logged at or after this time (a season's first day). */
  sinceMs?: number | null;
};

const roundEstimate = (value: number, unit: "lb" | "kg"): number => {
  if (!Number.isFinite(value)) return 0;
  return roundToPlate(value, unit, unit === "lb" ? 5 : 2.5);
};

export default function LiftProgressChart({ lift, unit, sinceMs = null }: Props) {
  const [data, setData] = useState<ChartDataPoint[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      setLoading(true);
      const sessions = await recentSessions(lift, 50);
      const points: ChartDataPoint[] = sinceSeason(sessions, sinceMs, (s) => s.createdAt)
        .filter((s) => s.est1rm && s.createdAt)
        .map((s) => ({
          date: new Date(s.createdAt!),
          est1rm: roundEstimate(s.est1rm, unit),
          pr: s.pr || false,
          week: s.week,
        }))
        .sort((a, b) => a.date.getTime() - b.date.getTime());
      setData(points);
      setLoading(false);
    })();
  }, [lift, unit, sinceMs]);

  if (loading) {
    return (
      <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 p-4 h-48 flex items-center justify-center">
        <div className="text-sm text-v2-ink-400">Loading {LIFT_LABELS[lift]}...</div>
      </div>
    );
  }

  if (data.length < 2) {
    return (
      <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 p-4">
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-bold text-v2-ink-50">{LIFT_LABELS[lift]}</h3>
        </div>
        <div className="h-32 flex items-center justify-center text-center text-sm text-v2-ink-400">
          {sinceMs != null
            ? "Not Enough Lifts Yet This Season. Earlier Lifts Are Under All Time."
            : "Log More Sessions To See Your Progress Chart"}
        </div>
      </div>
    );
  }

  const colors = LIFT_COLORS[lift];
  const minEst = Math.min(...data.map((d) => d.est1rm));
  const maxEst = Math.max(...data.map((d) => d.est1rm));
  const range = maxEst - minEst || 1;
  const padding = range * 0.1;
  const yMin = Math.floor(minEst - padding);
  const yMax = Math.ceil(maxEst + padding);
  const yRange = yMax - yMin || 1;

  const chartWidth = 320;
  const chartHeight = 140;
  const paddingLeft = 48;
  const paddingRight = 24;
  const paddingTop = 24;
  const paddingBottom = 32;
  const graphWidth = chartWidth - paddingLeft - paddingRight;
  const graphHeight = chartHeight - paddingTop - paddingBottom;

  const xScale = (index: number) =>
    paddingLeft + (index / (data.length - 1)) * graphWidth;
  const yScale = (value: number) =>
    paddingTop + graphHeight - ((value - yMin) / yRange) * graphHeight;

  // Build path
  const pathPoints = data.map((d, i) => `${xScale(i)},${yScale(d.est1rm)}`);
  const linePath = `M ${pathPoints.join(" L ")}`;
  
  // Area fill path
  const areaPath = `M ${paddingLeft},${yScale(yMin)} L ${pathPoints.join(" L ")} L ${xScale(data.length - 1)},${yScale(yMin)} Z`;

  // Y-axis labels
  const yLabels = [yMin, Math.round((yMin + yMax) / 2), yMax];

  // Date labels (first and last)
  const formatDate = (d: Date) =>
    `${d.getMonth() + 1}/${d.getDate()}`;

  const currentBest = Math.max(...data.map((d) => d.est1rm));
  const latestEst = data[data.length - 1]?.est1rm || 0;

  const labelAnchorForIndex = (index: number) => {
    if (index === 0) return "start";
    if (index === data.length - 1) return "end";
    return "middle";
  };

  const labelXForIndex = (index: number) => {
    const x = xScale(index);
    if (index === 0) return x + 6;
    if (index === data.length - 1) return x - 6;
    return x;
  };

  return (
    <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="font-bold text-v2-ink-50">{LIFT_LABELS[lift]}</h3>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-v2-ink-300">
            Best: <span className="font-bold text-v2-ink-50">{currentBest} {unit}</span>
          </span>
          <span className="text-v2-ink-300">
            Latest: <span className="font-bold" style={{ color: colors.line }}>{latestEst} {unit}</span>
          </span>
        </div>
      </div>
      
      <svg
        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
        className="w-full h-auto"
        style={{ maxHeight: "160px" }}
      >
        {/* Area fill */}
        <path d={areaPath} fill={colors.fill} opacity={0.5} />
        
        {/* Grid lines */}
        {yLabels.map((y) => (
          <line
            key={y}
            x1={paddingLeft}
            y1={yScale(y)}
            x2={chartWidth - paddingRight}
            y2={yScale(y)}
            stroke="var(--rule)"
            strokeDasharray="2,2"
          />
        ))}

        {/* Y-axis labels */}
        {yLabels.map((y) => (
          <text
            key={y}
            x={paddingLeft - 5}
            y={yScale(y)}
            textAnchor="end"
            dominantBaseline="middle"
            className="text-[10px] fill-v2-ink-400"
          >
            {y}
          </text>
        ))}

        {/* X-axis date labels */}
        <text
          x={paddingLeft}
          y={chartHeight - 5}
          textAnchor="start"
          className="text-[10px] fill-v2-ink-400"
        >
          {formatDate(data[0].date)}
        </text>
        <text
          x={chartWidth - paddingRight}
          y={chartHeight - 5}
          textAnchor="end"
          className="text-[10px] fill-v2-ink-400"
        >
          {formatDate(data[data.length - 1].date)}
        </text>

        {/* Line */}
        <path
          d={linePath}
          fill="none"
          stroke={colors.line}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {/* Data points */}
        {data.map((d, i) => {
          const labelAnchor = labelAnchorForIndex(i);
          const labelX = labelXForIndex(i);
          return (
          <g key={i}>
            {d.pr ? (
              <>
                {/* PR marker - star burst */}
                <circle
                  cx={xScale(i)}
                  cy={yScale(d.est1rm)}
                  r={8}
                  fill={colors.pr}
                  opacity={0.3}
                />
                <circle
                  cx={xScale(i)}
                  cy={yScale(d.est1rm)}
                  r={5}
                  fill={colors.pr}
                  stroke="var(--panel)"
                  strokeWidth={2}
                />
                <text
                  x={labelX}
                  y={yScale(d.est1rm) - 14}
                  textAnchor={labelAnchor}
                  className="text-[8px] font-bold fill-v2-warn-300"
                >
                  PR! {d.est1rm}
                </text>
              </>
            ) : (
              <>
                <circle
                  cx={xScale(i)}
                  cy={yScale(d.est1rm)}
                  r={3}
                  fill={colors.line}
                  stroke="var(--panel)"
                  strokeWidth={1.5}
                />
                <text
                  x={labelX}
                  y={yScale(d.est1rm) - 8}
                  textAnchor={labelAnchor}
                  className="text-[8px] fill-v2-ink-200"
                >
                  {d.est1rm}
                </text>
              </>
            )}
          </g>
        );})}
      </svg>
      
      {/* PR Legend */}
      {data.some((d) => d.pr) && (
        <div className="mt-2 flex items-center gap-2 text-xs text-v2-ink-400">
          <span className="inline-flex items-center gap-1">
            <span className="w-3 h-3 rounded-full bg-v2-warn-300"></span>
            Personal Record
          </span>
        </div>
      )}
    </div>
  );
}

type AllLiftsProps = {
  unit: "lb" | "kg";
  /**
   * The athlete's team. When it has started a season, the charts show that
   * season with an "All time" switch. Leave it out to always show everything.
   */
  team?: Team | null;
};

export function AllLiftsProgressCharts({ unit, team }: AllLiftsProps) {
  const lifts: Lift[] = ["bench", "squat", "deadlift"];
  const { season, view, setView, sinceMs } = useSeasonView(team);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-v2-heading text-2xl text-v2-ink-50">Lift Progress</h2>
        <span className="text-sm text-v2-ink-400">Est. 1RM Over Time</span>
      </div>
      <SeasonSwitch season={season} view={view} onChange={setView} />
      <div className="grid gap-4 md:grid-cols-2">
        {lifts.map((lift) => (
          <LiftProgressChart key={lift} lift={lift} unit={unit} sinceMs={sinceMs} />
        ))}
      </div>
    </div>
  );
}
