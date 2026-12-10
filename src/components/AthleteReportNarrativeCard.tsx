import React, { useEffect, useMemo, useState } from "react";
import type { Profile, SessionRecord, Team } from "../lib/db";
import {
  buildAnonymizedAthleteMetrics,
  deleteAthleteReportNote,
  draftAthleteReportNarrative,
  loadAthleteReportNote,
  resolveNarrativeForDisplay,
  sanitizeReportNoteKey,
  saveAthleteReportNote,
  type AthleteAttendanceSummary,
  type AthleteReportNarrative,
} from "../lib/aiReport";

type Props = {
  profile: Profile;
  sessions: SessionRecord[];
  attendance: AthleteAttendanceSummary | null;
  team?: Team | null;
  seasonKey?: string | null;
  seasonLabel?: string | null;
  onNarrativeChange?: (narrative: AthleteReportNarrative | null) => void;
};

const linesToList = (value: string): string[] =>
  value
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-•*]\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 4);

const listToLines = (items: string[]): string => items.join("\n");

export default function AthleteReportNarrativeCard({
  profile,
  sessions,
  attendance,
  team,
  seasonKey,
  seasonLabel,
  onNarrativeChange,
}: Props) {
  const noteKey = useMemo(() => sanitizeReportNoteKey(seasonKey), [seasonKey]);
  const [loadingNote, setLoadingNote] = useState(true);
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);

  const [headline, setHeadline] = useState("");
  const [summary, setSummary] = useState("");
  const [highlightsText, setHighlightsText] = useState("");
  const [focusText, setFocusText] = useState("");
  const [coachFocus, setCoachFocus] = useState("");
  const [includeInReport, setIncludeInReport] = useState(true);
  const [meta, setMeta] = useState<{
    source?: "ai" | "coach";
    model?: string;
    metricsHash?: string;
    cached?: boolean;
    remainingToday?: number;
    dailyLimit?: number;
  }>({});
  const [dirty, setDirty] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const hasContent = Boolean(headline.trim() || summary.trim());

  const currentNarrative = useMemo<AthleteReportNarrative | null>(() => {
    if (!hasContent) return null;
    return {
      headline: headline.trim(),
      summary: summary.trim(),
      highlights: linesToList(highlightsText),
      nextCycleFocus: linesToList(focusText),
      coachFocus: coachFocus.trim(),
      metricsHash: meta.metricsHash,
      model: meta.model,
      source: meta.source ?? "coach",
      includeInReport,
    };
  }, [hasContent, headline, summary, highlightsText, focusText, coachFocus, meta, includeInReport]);

  useEffect(() => {
    onNarrativeChange?.(currentNarrative);
  }, [currentNarrative, onNarrativeChange]);

  useEffect(() => {
    let active = true;
    setLoadingNote(true);
    setStatusMessage(null);
    setDirty(false);

    (async () => {
      const saved = await loadAthleteReportNote(profile.uid, noteKey);
      if (!active) return;
      if (saved) {
        const display = resolveNarrativeForDisplay(saved, profile.firstName);
        setHeadline(display.headline);
        setSummary(display.summary);
        setHighlightsText(listToLines(display.highlights));
        setFocusText(listToLines(display.nextCycleFocus));
        setCoachFocus(saved.coachFocus ?? "");
        setIncludeInReport(saved.includeInReport !== false);
        setMeta({
          source: saved.source,
          model: saved.model,
          metricsHash: saved.metricsHash,
        });
      } else {
        setHeadline("");
        setSummary("");
        setHighlightsText("");
        setFocusText("");
        setCoachFocus("");
        setIncludeInReport(true);
        setMeta({});
      }
      setLoadingNote(false);
    })();

    return () => {
      active = false;
    };
  }, [profile.uid, profile.firstName, noteKey]);

  const handleDraft = async (forceRefresh: boolean) => {
    if (drafting) return;
    setDrafting(true);
    setStatusMessage(null);
    try {
      const metrics = buildAnonymizedAthleteMetrics({
        profile,
        sessions,
        attendance,
        team,
        seasonLabel,
      });
      const response = await draftAthleteReportNarrative({
        athleteUid: profile.uid,
        noteKey,
        metrics,
        coachFocus,
        forceRefresh,
      });
      const display = resolveNarrativeForDisplay(response.narrative, profile.firstName);
      setHeadline(display.headline);
      setSummary(display.summary);
      setHighlightsText(listToLines(display.highlights));
      setFocusText(listToLines(display.nextCycleFocus));
      setIncludeInReport(response.narrative.includeInReport !== false);
      setMeta({
        source: response.narrative.source ?? "ai",
        model: response.narrative.model,
        metricsHash: response.narrative.metricsHash,
        cached: response.cached,
        remainingToday: response.remainingToday,
        dailyLimit: response.dailyLimit,
      });
      setDirty(false);
      setStatusMessage({
        kind: "success",
        text: response.cached
          ? "Loaded cached AI summary ($0 — metrics unchanged). Edit anytime or click Regenerate."
          : "AI summary drafted and saved. Review or tweak before clicking Report.",
      });
    } catch (err: any) {
      setStatusMessage({
        kind: "error",
        text: err?.message ?? "Could not draft AI summary right now.",
      });
    } finally {
      setDrafting(false);
    }
  };

  const handleSave = async () => {
    if (!currentNarrative || saving) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      await saveAthleteReportNote(profile.uid, noteKey, currentNarrative);
      setMeta((prev) => ({ ...prev, source: "coach", cached: false }));
      setDirty(false);
      setStatusMessage({
        kind: "success",
        text: "Coach summary saved for this athlete's report card.",
      });
    } catch (err: any) {
      setStatusMessage({
        kind: "error",
        text: err?.message ?? "Could not save coach summary.",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    if (clearing) return;
    setClearing(true);
    setStatusMessage(null);
    try {
      await deleteAthleteReportNote(profile.uid, noteKey);
      setHeadline("");
      setSummary("");
      setHighlightsText("");
      setFocusText("");
      setCoachFocus("");
      setIncludeInReport(true);
      setMeta({});
      setDirty(false);
      setStatusMessage({ kind: "success", text: "Report summary cleared." });
    } catch (err: any) {
      setStatusMessage({
        kind: "error",
        text: err?.message ?? "Could not clear summary.",
      });
    } finally {
      setClearing(false);
    }
  };

  const inputClass =
    "w-full rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-1.5 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-info-500 focus:outline-none";

  return (
    <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-950/60 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="h-px w-4 bg-v2-accent-600" />
          <span className="font-v2-heading text-v2-xs uppercase tracking-[0.2em] text-v2-accent-300 font-semibold">
            Report Card Summary (AI Draft)
          </span>
          {meta.cached && (
            <span className="rounded-v2-sm border border-v2-success-600/40 bg-v2-success-600/10 px-2 py-0.5 font-v2-mono text-[10px] text-v2-success-300">
              Cached ($0)
            </span>
          )}
          {typeof meta.remainingToday === "number" && typeof meta.dailyLimit === "number" && (
            <span className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-2 py-0.5 font-v2-mono text-[10px] text-v2-ink-400">
              {meta.remainingToday}/{meta.dailyLimit} drafts left today
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            className="inline-flex items-center justify-center rounded-v2-sm border border-v2-accent-600/60 bg-v2-accent-700/20 px-3 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-accent-200 hover:bg-v2-accent-700/35 disabled:opacity-50"
            onClick={() => void handleDraft(false)}
            disabled={drafting || loadingNote}
          >
            {drafting ? "Drafting..." : hasContent ? "Refresh AI Draft" : "Draft With AI"}
          </button>
          {hasContent && (
            <button
              type="button"
              className="inline-flex items-center justify-center rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-2.5 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-300 hover:bg-v2-surface-800 disabled:opacity-50"
              onClick={() => void handleDraft(true)}
              disabled={drafting || loadingNote}
              title="Force a new AI generation even if metrics have not changed"
            >
              Regenerate
            </button>
          )}
        </div>
      </div>

      <p className="font-v2-body text-v2-xs text-v2-ink-400">
        Uses Claude Haiku 5.5 on anonymized lift &amp; attendance numbers only (no student names sent).
        Review or edit before clicking <strong className="text-v2-ink-200">Print / Export PDF</strong>.
      </p>

      <div className="space-y-1">
        <label className="block font-v2-heading text-[11px] uppercase tracking-[0.16em] text-v2-ink-400">
          Optional Coach Angle (no student names)
        </label>
        <input
          type="text"
          className={inputClass}
          maxLength={160}
          value={coachFocus}
          onChange={(e) => {
            setCoachFocus(e.target.value);
            setDirty(true);
          }}
          placeholder="e.g., Great squat consistency; focus on bench bar speed and lockouts next cycle"
          disabled={drafting}
        />
      </div>

      {statusMessage && (
        <div
          className={`rounded-v2-sm border px-3 py-2 font-v2-body text-v2-xs ${
            statusMessage.kind === "success"
              ? "border-v2-success-600/40 bg-v2-success-600/10 text-v2-success-300"
              : "border-v2-danger-600/50 bg-v2-danger-600/10 text-v2-danger-300"
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      {loadingNote ? (
        <div className="font-v2-body text-v2-xs text-v2-ink-500">Loading saved summary...</div>
      ) : (
        <div className="space-y-3 pt-1">
          <div className="space-y-1">
            <label className="block font-v2-heading text-[11px] uppercase tracking-[0.16em] text-v2-ink-400">
              Headline
            </label>
            <input
              type="text"
              className={inputClass}
              maxLength={120}
              value={headline}
              onChange={(e) => {
                setHeadline(e.target.value);
                setDirty(true);
              }}
              placeholder="Click 'Draft With AI' or type your own headline"
            />
          </div>

          <div className="space-y-1">
            <label className="block font-v2-heading text-[11px] uppercase tracking-[0.16em] text-v2-ink-400">
              Coach Summary Paragraph
            </label>
            <textarea
              className={`${inputClass} min-h-[76px] resize-y`}
              maxLength={700}
              value={summary}
              onChange={(e) => {
                setSummary(e.target.value);
                setDirty(true);
              }}
              placeholder="2-3 sentences summarizing progress for the athlete and parents..."
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="block font-v2-heading text-[11px] uppercase tracking-[0.16em] text-v2-ink-400">
                Highlights (one per line)
              </label>
              <textarea
                className={`${inputClass} min-h-[72px] resize-y`}
                value={highlightsText}
                onChange={(e) => {
                  setHighlightsText(e.target.value);
                  setDirty(true);
                }}
                placeholder="Squat est. 1RM climbed +25 lb&#10;92% attendance across the season"
              />
            </div>
            <div className="space-y-1">
              <label className="block font-v2-heading text-[11px] uppercase tracking-[0.16em] text-v2-ink-400">
                Next-Cycle Focus (one per line)
              </label>
              <textarea
                className={`${inputClass} min-h-[72px] resize-y`}
                value={focusText}
                onChange={(e) => {
                  setFocusText(e.target.value);
                  setDirty(true);
                }}
                placeholder="Push Week 3 AMRAP sets with crisp technique&#10;Stay consistent on Tuesday bench days"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="inline-flex items-center gap-2 font-v2-body text-v2-xs text-v2-ink-300 cursor-pointer select-none">
              <input
                type="checkbox"
                className="rounded border-v2-surface-600 bg-v2-surface-900 text-v2-accent-600 focus:ring-v2-accent-600"
                checked={includeInReport}
                onChange={(e) => {
                  setIncludeInReport(e.target.checked);
                  setDirty(true);
                }}
              />
              Include summary in printed PDF report
            </label>

            <div className="flex items-center gap-2">
              {hasContent && (
                <button
                  type="button"
                  className="inline-flex items-center justify-center rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-300 hover:bg-v2-surface-800 disabled:opacity-50"
                  onClick={() => void handleClear()}
                  disabled={clearing || saving}
                >
                  {clearing ? "Clearing..." : "Clear"}
                </button>
              )}
              <button
                type="button"
                className="inline-flex items-center justify-center rounded-v2-sm border border-v2-info-600/60 bg-v2-info-600/20 px-3 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-info-200 hover:bg-v2-info-600/35 disabled:opacity-50"
                onClick={() => void handleSave()}
                disabled={!hasContent || saving || (!dirty && meta.source === "coach")}
              >
                {saving ? "Saving..." : dirty ? "Save Note" : "Saved"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
