import React, { useEffect, useState } from "react";
import {
  fetchAthleteSessions,
  fetchTeamProfiles,
  formatTeamLabel,
  loadAttendanceSheet,
  type AttendanceSheet,
  type Profile,
  type RosterEntry,
  type SessionRecord,
  type Team,
} from "../lib/db";
import {
  askRosterAssistant,
  buildAnonymizedRosterSnapshot,
  replaceRosterAliases,
  type RosterAliasEntry,
  type RosterAssistantAnswer,
} from "../lib/aiCoachClient";

type Props = {
  isOpen: boolean;
  onClose: () => void;
  rosterRows: RosterEntry[];
  team?: Team | null;
  seasonLabel?: string;
  onSelectAthleteUid?: (uid: string) => void;
};

type Exchange = {
  id: string;
  question: string;
  answer: RosterAssistantAnswer;
  aliasMap: Record<string, RosterAliasEntry>;
};

const STARTER_PROMPTS = [
  "Who missed 2 or more of the last 6 attendance sessions?",
  "Top 5 squat est. 1RM gains on this roster?",
  "Who hasn't logged a lift in 14+ days?",
  "Draft a short, upbeat Friday team & parent strength recap.",
];

export default function CoachAssistantDrawer({
  isOpen,
  onClose,
  rosterRows,
  team,
  seasonLabel = "Current View",
  onSelectAthleteUid,
}: Props) {
  const [question, setQuestion] = useState("");
  const [loadingData, setLoadingData] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Exchange[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [quota, setQuota] = useState<{ remaining?: number; limit?: number }>({});

  const [cachedContext, setCachedContext] = useState<{
    key: string;
    profilesByUid: Record<string, Profile>;
    sessionsByUid: Record<string, SessionRecord[]>;
    attendanceSheet: AttendanceSheet | null;
  } | null>(null);

  const contextKey = `${team ?? "all"}:${rosterRows.map((r) => r.uid).sort().join(",")}`;
  const teamLabel = team ? formatTeamLabel(team) : "Selected Roster";

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  const ensureRosterMetricsLoaded = async () => {
    if (cachedContext && cachedContext.key === contextKey) {
      return cachedContext;
    }
    setLoadingData(true);
    try {
      const targetRows = rosterRows.slice(0, 150);
      const attendancePromise = team
        ? loadAttendanceSheet(team).catch(() => null)
        : Promise.resolve(null);
      const profilesPromise = team
        ? fetchTeamProfiles(team).catch(() => [] as Profile[])
        : Promise.resolve([] as Profile[]);

      // Load recent sessions per athlete in small parallel batches.
      const sessionsByUid: Record<string, SessionRecord[]> = {};
      const batchSize = 15;
      for (let i = 0; i < targetRows.length; i += batchSize) {
        const chunk = targetRows.slice(i, i + batchSize);
        const results = await Promise.all(
          chunk.map((row) =>
            fetchAthleteSessions(row.uid, 30, (team || row.team) as Team | undefined)
              .then((list) => ({ uid: row.uid, list }))
              .catch(() => ({ uid: row.uid, list: [] as SessionRecord[] }))
          )
        );
        for (const item of results) {
          sessionsByUid[item.uid] = item.list;
        }
      }

      const [attendanceSheet, teamProfiles] = await Promise.all([
        attendancePromise,
        profilesPromise,
      ]);
      const profilesByUid: Record<string, Profile> = {};
      for (const p of teamProfiles) {
        if (p?.uid) profilesByUid[p.uid] = p;
      }
      const next = { key: contextKey, profilesByUid, sessionsByUid, attendanceSheet };
      setCachedContext(next);
      return next;
    } finally {
      setLoadingData(false);
    }
  };

  const handleAsk = async (promptText?: string) => {
    const q = (promptText ?? question).trim();
    if (!q || asking) return;
    if (rosterRows.length === 0) {
      setError("No athletes in the current roster view to analyze.");
      return;
    }

    setAsking(true);
    setError(null);
    try {
      const loaded = await ensureRosterMetricsLoaded();
      const { snapshot, aliasMap } = buildAnonymizedRosterSnapshot({
        rosterRows,
        profilesByUid: loaded.profilesByUid,
        sessionsByUid: loaded.sessionsByUid,
        attendanceSheet: loaded.attendanceSheet,
        teamLabel,
        seasonLabel,
      });

      const response = await askRosterAssistant({
        question: q,
        snapshot,
      });

      setHistory((prev) => [
        {
          id: `${Date.now()}`,
          question: q,
          answer: response.result,
          aliasMap,
        },
        ...prev,
      ]);
      setQuota({ remaining: response.remainingToday, limit: response.dailyLimit });
      if (!promptText) setQuestion("");
    } catch (err: any) {
      setError(err?.message ?? "Could not answer that question right now.");
    } finally {
      setAsking(false);
    }
  };

  const handleCopyDraft = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      // ignore clipboard error
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="AI Coach Assistant"
    >
      <div
        className="w-full max-w-xl h-full bg-v2-surface-950 border-l border-v2-surface-800 shadow-v2-elev-2 flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-v2-surface-800 bg-v2-surface-900">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="h-px w-5 bg-v2-accent-600" />
              <span className="font-v2-heading text-v2-xs uppercase tracking-[0.22em] text-v2-accent-300 font-semibold">
                AI Coach Assistant
              </span>
              {typeof quota.remaining === "number" && typeof quota.limit === "number" && (
                <span className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-2 py-0.5 font-v2-mono text-[10px] text-v2-ink-400">
                  {quota.remaining}/{quota.limit} left today
                </span>
              )}
            </div>
            <h2 className="font-v2-heading text-v2-lg font-semibold text-v2-ink-50 uppercase tracking-tight">
              Ask Your Roster ({rosterRows.length} athletes)
            </h2>
            <p className="font-v2-body text-v2-xs text-v2-ink-400">
              {teamLabel} · Names are replaced with anonymous codes (A01, A02…) before sending to
              Claude and restored locally.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-3 py-1.5 font-v2-heading text-v2-xs uppercase tracking-[0.16em] text-v2-ink-300 hover:bg-v2-surface-800"
          >
            Close
          </button>
        </div>

        {/* Input & Starters */}
        <div className="p-4 border-b border-v2-surface-800 space-y-3 bg-v2-surface-900/40">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void handleAsk();
            }}
          >
            <input
              type="text"
              className="flex-1 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-accent-500 focus:outline-none"
              maxLength={260}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about attendance, PRs, gains, or draft a team recap..."
              disabled={asking}
            />
            <button
              type="submit"
              className="rounded-v2-sm bg-v2-accent-700 px-4 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.16em] text-v2-ink-50 hover:bg-v2-accent-600 disabled:opacity-50"
              disabled={asking || !question.trim()}
            >
              {loadingData ? "Loading..." : asking ? "Thinking..." : "Ask"}
            </button>
          </form>

          <div className="flex flex-wrap gap-1.5">
            {STARTER_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => void handleAsk(prompt)}
                disabled={asking}
                className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-2.5 py-1 font-v2-body text-[11px] text-v2-ink-300 hover:border-v2-info-500/60 hover:text-v2-ink-100 disabled:opacity-50 text-left"
              >
                {prompt}
              </button>
            ))}
          </div>

          {error && (
            <div className="rounded-v2-sm border border-v2-danger-600/50 bg-v2-danger-600/10 px-3 py-2 font-v2-body text-v2-xs text-v2-danger-300">
              {error}
            </div>
          )}
        </div>

        {/* Results Feed */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {history.length === 0 ? (
            <div className="rounded-v2-md border border-dashed border-v2-surface-800 p-6 text-center space-y-2">
              <div className="font-v2-heading text-v2-sm uppercase tracking-[0.16em] text-v2-ink-300">
                Ready For Coach Questions
              </div>
              <p className="font-v2-body text-v2-xs text-v2-ink-500">
                Tap a starter prompt above or ask anything about your current team&apos;s lifting
                progress, PR leaders, attendance drops, or weekly updates.
              </p>
            </div>
          ) : (
            history.map((item) => {
              const resolvedAnswer = replaceRosterAliases(item.answer.answer, item.aliasMap);
              const resolvedBullets = item.answer.bullets.map((b) =>
                replaceRosterAliases(b, item.aliasMap)
              );
              const resolvedDraft = item.answer.draftMessage
                ? replaceRosterAliases(item.answer.draftMessage, item.aliasMap)
                : "";
              const mentionedAthletes = item.answer.referencedAliases
                .map((code) => item.aliasMap[code])
                .filter((entry): entry is RosterAliasEntry => Boolean(entry));

              return (
                <div
                  key={item.id}
                  className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 p-4 space-y-3"
                >
                  <div className="font-v2-heading text-v2-xs uppercase tracking-[0.16em] text-v2-info-300">
                    Q: {item.question}
                  </div>
                  <p className="font-v2-body text-v2-sm text-v2-ink-100 leading-relaxed">
                    {resolvedAnswer}
                  </p>
                  {resolvedBullets.length > 0 && (
                    <ul className="list-disc pl-5 space-y-1 font-v2-body text-v2-xs text-v2-ink-300">
                      {resolvedBullets.map((b, idx) => (
                        <li key={idx}>{b}</li>
                      ))}
                    </ul>
                  )}

                  {resolvedDraft && (
                    <div className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-v2-heading text-[11px] uppercase tracking-[0.16em] text-v2-accent-300">
                          Ready-To-Send Draft
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyDraft(item.id, resolvedDraft)}
                          className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-2.5 py-0.5 font-v2-heading text-[10px] uppercase tracking-[0.14em] text-v2-ink-200 hover:bg-v2-surface-800"
                        >
                          {copiedId === item.id ? "Copied!" : "Copy Text"}
                        </button>
                      </div>
                      <pre className="whitespace-pre-wrap font-v2-body text-v2-xs text-v2-ink-200 leading-relaxed">
                        {resolvedDraft}
                      </pre>
                    </div>
                  )}

                  {mentionedAthletes.length > 0 && onSelectAthleteUid && (
                    <div className="pt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-v2-heading text-[10px] uppercase tracking-[0.16em] text-v2-ink-500 mr-1">
                        Open Athlete:
                      </span>
                      {mentionedAthletes.map((athlete) => (
                        <button
                          key={athlete.uid}
                          type="button"
                          onClick={() => {
                            onSelectAthleteUid(athlete.uid);
                            onClose();
                          }}
                          className="rounded-v2-sm border border-v2-info-600/40 bg-v2-info-600/10 px-2 py-0.5 font-v2-body text-[11px] text-v2-info-200 hover:bg-v2-info-600/25"
                        >
                          {athlete.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
