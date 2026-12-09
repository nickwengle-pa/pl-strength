import React, { useEffect, useState } from "react";
import {
  loadProgramOutline,
  type Lift,
  type Profile,
  type SessionRecord,
  type Team,
} from "../lib/db";
import type { AthleteAttendanceSummary } from "../lib/aiReport";
import {
  buildProgressionMetricsInput,
  loadCachedProgressionAdvice,
  requestProgressionAdvice,
  type AthleteProgressionAdvice,
  type LiftProgressionAction,
} from "../lib/aiCoachClient";

type Props = {
  profile: Profile;
  sessions: SessionRecord[];
  attendance: AthleteAttendanceSummary | null;
  team?: Team | null;
  /** Optional coach callback to apply a suggested TM directly for a lift. */
  onApplySuggestedTm?: (lift: Lift, nextTm: number) => Promise<void> | void;
};

const LIFT_LABELS: Record<Lift, string> = {
  bench: "Bench Press",
  squat: "Back Squat",
  deadlift: "Deadlift",
};

const STATUS_BADGES: Record<
  AthleteProgressionAdvice["overallStatus"],
  { label: string; cls: string }
> = {
  progressing: {
    label: "Progressing",
    cls: "border-v2-success-600/40 bg-v2-success-600/15 text-v2-success-300",
  },
  steady: {
    label: "Steady",
    cls: "border-v2-info-600/40 bg-v2-info-600/15 text-v2-info-300",
  },
  plateau_watch: {
    label: "Plateau Watch",
    cls: "border-v2-warn-600/50 bg-v2-warn-600/15 text-v2-warn-300",
  },
  deload_recommended: {
    label: "Deload Watch",
    cls: "border-v2-danger-600/50 bg-v2-danger-600/15 text-v2-danger-300",
  },
};

const ACTION_BADGES: Record<LiftProgressionAction, { label: string; cls: string }> = {
  increase: {
    label: "Increase TM",
    cls: "border-v2-success-600/40 bg-v2-success-600/15 text-v2-success-300",
  },
  hold: {
    label: "Hold TM",
    cls: "border-v2-warn-600/50 bg-v2-warn-600/15 text-v2-warn-300",
  },
  deload: {
    label: "Deload -10%",
    cls: "border-v2-danger-600/50 bg-v2-danger-600/15 text-v2-danger-300",
  },
  build_baseline: {
    label: "Build Baseline",
    cls: "border-v2-surface-700 bg-v2-surface-900 text-v2-ink-400",
  },
};

export default function ProgressionAdvisorCard({
  profile,
  sessions,
  attendance,
  team,
  onApplySuggestedTm,
}: Props) {
  const [advice, setAdvice] = useState<AthleteProgressionAdvice | null>(null);
  const [loading, setLoading] = useState(false);
  const [applyingLift, setApplyingLift] = useState<Lift | null>(null);
  const [appliedLifts, setAppliedLifts] = useState<Partial<Record<Lift, boolean>>>({});
  const [meta, setMeta] = useState<{
    cached?: boolean;
    remainingToday?: number;
    dailyLimit?: number;
  }>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setError(null);
    setAppliedLifts({});
    setMeta({});
    loadCachedProgressionAdvice(profile.uid).then((saved) => {
      if (active) setAdvice(saved);
    });
    return () => {
      active = false;
    };
  }, [profile.uid]);

  const handleAnalyze = async (forceRefresh: boolean) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const outline = await loadProgramOutline().catch(() => null);
      const metrics = buildProgressionMetricsInput({
        profile,
        sessions,
        attendance,
        team,
        outline,
      });
      const res = await requestProgressionAdvice({
        athleteUid: profile.uid,
        metrics,
        forceRefresh,
      });
      setAdvice(res.advice);
      setAppliedLifts({});
      setMeta({
        cached: res.cached,
        remainingToday: res.remainingToday,
        dailyLimit: res.dailyLimit,
      });
    } catch (err: any) {
      setError(err?.message ?? "Could not analyze progression right now.");
    } finally {
      setLoading(false);
    }
  };

  const handleApply = async (lift: Lift, nextTm: number) => {
    if (!onApplySuggestedTm || applyingLift) return;
    setApplyingLift(lift);
    setError(null);
    try {
      await onApplySuggestedTm(lift, nextTm);
      setAppliedLifts((prev) => ({ ...prev, [lift]: true }));
    } catch (err: any) {
      setError(err?.message ?? `Could not update ${LIFT_LABELS[lift]} TM.`);
    } finally {
      setApplyingLift(null);
    }
  };

  const statusMeta = advice ? STATUS_BADGES[advice.overallStatus] : null;

  return (
    <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-950/60 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="h-px w-4 bg-v2-info-500" />
          <span className="font-v2-heading text-v2-xs uppercase tracking-[0.2em] text-v2-info-300 font-semibold">
            AI Progression &amp; Deload Advisor
          </span>
          {statusMeta && (
            <span
              className={`rounded-v2-sm border px-2 py-0.5 font-v2-heading text-[10px] font-semibold uppercase tracking-[0.14em] ${statusMeta.cls}`}
            >
              {statusMeta.label}
            </span>
          )}
          {meta.cached && (
            <span className="rounded-v2-sm border border-v2-success-600/40 bg-v2-success-600/10 px-2 py-0.5 font-v2-mono text-[10px] text-v2-success-300">
              Cached ($0)
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            className="inline-flex items-center justify-center rounded-v2-sm border border-v2-info-600/60 bg-v2-info-600/20 px-3 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-info-200 hover:bg-v2-info-600/35 disabled:opacity-50"
            onClick={() => void handleAnalyze(false)}
            disabled={loading}
          >
            {loading ? "Analyzing..." : advice ? "Check Latest" : "Analyze Progression"}
          </button>
          {advice && (
            <button
              type="button"
              className="inline-flex items-center justify-center rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-2.5 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-300 hover:bg-v2-surface-800 disabled:opacity-50"
              onClick={() => void handleAnalyze(true)}
              disabled={loading}
            >
              Re-Run
            </button>
          )}
        </div>
      </div>

      {!advice && !error && (
        <p className="font-v2-body text-v2-xs text-v2-ink-400">
          Combines 5/3/1 AMRAP target math with Claude Haiku 5.5 to flag plateaus, suggest next-cycle
          TM jumps or 10% deloads, and pick an accessory focus. Never edits TMs unless you click Apply.
        </p>
      )}

      {error && (
        <div className="rounded-v2-sm border border-v2-danger-600/50 bg-v2-danger-600/10 px-3 py-2 font-v2-body text-v2-xs text-v2-danger-300">
          {error}
        </div>
      )}

      {advice && (
        <div className="space-y-3">
          <p className="font-v2-body text-v2-sm text-v2-ink-200 leading-relaxed">
            {advice.summary}
          </p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {(["bench", "squat", "deadlift"] as Lift[]).map((liftKey) => {
              const item = advice.lifts[liftKey];
              if (!item) return null;
              const badge = ACTION_BADGES[item.action];
              const canApply =
                Boolean(onApplySuggestedTm) &&
                item.suggestedTm !== null &&
                item.suggestedTm > 0 &&
                item.delta !== 0 &&
                !appliedLifts[liftKey];
              const deltaText =
                item.delta > 0
                  ? `+${item.delta} ${advice.unit}`
                  : item.delta < 0
                  ? `${item.delta} ${advice.unit}`
                  : "No change";

              return (
                <div
                  key={liftKey}
                  className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 p-3 flex flex-col justify-between gap-2"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-100">
                        {LIFT_LABELS[liftKey]}
                      </span>
                      <span
                        className={`rounded-v2-sm border px-1.5 py-0.5 font-v2-heading text-[10px] font-semibold uppercase tracking-[0.12em] ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                    </div>

                    <div className="font-v2-mono tabular-nums text-v2-xs text-v2-ink-300">
                      {item.currentTm ? `${item.currentTm} ${advice.unit}` : "No TM"}
                      {item.suggestedTm && item.delta !== 0 ? (
                        <>
                          {" → "}
                          <strong className="text-v2-ink-50">
                            {item.suggestedTm} {advice.unit}
                          </strong>{" "}
                          <span className="text-v2-ink-400">({deltaText})</span>
                        </>
                      ) : (
                        <span className="text-v2-ink-500"> ({deltaText})</span>
                      )}
                    </div>

                    <p className="font-v2-body text-v2-xs text-v2-ink-400 leading-snug">
                      {item.reason}
                    </p>
                  </div>

                  {canApply && item.suggestedTm && (
                    <button
                      type="button"
                      className="mt-1 w-full rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-2.5 py-1 font-v2-heading text-[11px] font-semibold uppercase tracking-[0.14em] text-v2-info-300 hover:bg-v2-surface-800 disabled:opacity-50"
                      onClick={() => void handleApply(liftKey, item.suggestedTm!)}
                      disabled={applyingLift !== null}
                    >
                      {applyingLift === liftKey
                        ? "Applying..."
                        : `Apply ${item.suggestedTm} ${advice.unit} TM`}
                    </button>
                  )}
                  {appliedLifts[liftKey] && (
                    <div className="font-v2-mono text-[11px] text-v2-success-300">
                      Applied new TM
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {advice.accessoryCue && (
            <div className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900/70 px-3 py-2 font-v2-body text-v2-xs text-v2-ink-300">
              <strong className="font-v2-heading uppercase tracking-[0.14em] text-v2-ink-200 mr-1.5">
                Accessory / Technique Cue:
              </strong>
              {advice.accessoryCue}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
