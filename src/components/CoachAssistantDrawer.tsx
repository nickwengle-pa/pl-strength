import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  fetchAthleteSessions,
  fetchTeamProfiles,
  formatTeamLabel,
  listRoster,
  loadAttendanceSheet,
  TEAM_DEFINITIONS,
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
  /** Optional pre-loaded roster rows. When omitted, loads automatically from Firestore. */
  rosterRows?: RosterEntry[];
  team?: Team | null;
  /** Teams this coach/admin is allowed to switch between inside the drawer. */
  availableTeams?: Team[];
  seasonLabel?: string;
  onSelectAthleteUid?: (uid: string) => void;
};

type Exchange = {
  id: string;
  question: string;
  teamLabel: string;
  answer: RosterAssistantAnswer;
  aliasMap: Record<string, RosterAliasEntry>;
};

const STARTER_PROMPTS = [
  "Who missed 2+ of the last 6 sessions?",
  "Top 5 squat est. 1RM gains?",
  "Who hasn't logged a lift in 14+ days?",
  "Draft a Friday team & parent recap.",
];

const ALL_TEAM_IDS: Team[] = TEAM_DEFINITIONS.map((d) => d.id);

export default function CoachAssistantDrawer({
  isOpen,
  onClose,
  rosterRows,
  team,
  availableTeams,
  seasonLabel = "Current View",
  onSelectAthleteUid,
}: Props) {
  const teamOptions = useMemo<Team[]>(
    () => (availableTeams && availableTeams.length > 0 ? availableTeams : ALL_TEAM_IDS),
    [availableTeams]
  );

  const [selectedTeam, setSelectedTeam] = useState<Team | null>(
    () => team ?? teamOptions[0] ?? "football-varsity"
  );
  const [selfLoadedRows, setSelfLoadedRows] = useState<RosterEntry[] | null>(null);
  const [loadingRoster, setLoadingRoster] = useState(false);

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

  // Sync default team when parent's active team changes
  useEffect(() => {
    if (team) {
      setSelectedTeam(team);
    } else if (!selectedTeam && teamOptions.length > 0) {
      setSelectedTeam(teamOptions[0] ?? null);
    }
  }, [team, selectedTeam, teamOptions]);

  // Self-load active roster when opened globally (e.g. from NavV2)
  useEffect(() => {
    if (!isOpen || rosterRows) return;
    let active = true;
    setLoadingRoster(true);
    listRoster()
      .then((rows) => {
        if (!active) return;
        const athletesOnly = rows.filter(
          (r) => !r.roles?.includes("coach") && !r.roles?.includes("admin")
        );
        setSelfLoadedRows(athletesOnly);
      })
      .catch((err: any) => {
        if (!active) return;
        setError(err?.message ?? "Could not load team roster.");
      })
      .finally(() => {
        if (active) setLoadingRoster(false);
      });
    return () => {
      active = false;
    };
  }, [isOpen, rosterRows]);

  const activeRows = useMemo<RosterEntry[]>(() => {
    if (rosterRows) return rosterRows;
    const base = selfLoadedRows ?? [];
    if (!selectedTeam) return base;
    return base.filter(
      (r) =>
        (r.teamScopes && r.teamScopes.includes(selectedTeam)) ||
        r.team === selectedTeam ||
        r.teamAnchor === selectedTeam
    );
  }, [rosterRows, selfLoadedRows, selectedTeam]);

  const contextKey = `${selectedTeam ?? "all"}:${activeRows.map((r) => r.uid).sort().join(",")}`;
  const teamLabel = selectedTeam ? formatTeamLabel(selectedTeam) : "All Teams";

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
      const targetRows = activeRows.slice(0, 150);
      const attendancePromise = selectedTeam
        ? loadAttendanceSheet(selectedTeam).catch(() => null)
        : Promise.resolve(null);
      const profilesPromise = selectedTeam
        ? fetchTeamProfiles(selectedTeam).catch(() => [] as Profile[])
        : Promise.resolve([] as Profile[]);

      const sessionsByUid: Record<string, SessionRecord[]> = {};
      const batchSize = 15;
      for (let i = 0; i < targetRows.length; i += batchSize) {
        const chunk = targetRows.slice(i, i + batchSize);
        const results = await Promise.all(
          chunk.map((row) =>
            fetchAthleteSessions(row.uid, 30, (selectedTeam || row.team) as Team | undefined)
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
    if (!q || asking || loadingRoster) return;
    if (activeRows.length === 0) {
      setError(`No active athletes found on ${teamLabel} to analyze.`);
      return;
    }

    setAsking(true);
    setError(null);
    try {
      const loaded = await ensureRosterMetricsLoaded();
      const { snapshot, aliasMap } = buildAnonymizedRosterSnapshot({
        rosterRows: activeRows,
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
          teamLabel,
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

  if (!isOpen || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[75] flex justify-end bg-black/75 backdrop-blur-sm"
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
        <div className="px-5 py-4 border-b border-v2-surface-800 bg-v2-surface-900 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="inline-block h-2 w-2 rounded-full bg-v2-accent-500" />
              <span className="font-v2-heading text-v2-sm font-semibold uppercase tracking-[0.18em] text-v2-ink-50">
                AI Coach
              </span>
              <span className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-2 py-0.5 font-v2-mono text-[10px] text-v2-ink-400">
                {loadingRoster ? "Loading…" : `${activeRows.length} athletes`}
              </span>
              {typeof quota.remaining === "number" && typeof quota.limit === "number" && (
                <span className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-2 py-0.5 font-v2-mono text-[10px] text-v2-ink-400">
                  {quota.remaining}/{quota.limit} left
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-3 py-1.5 font-v2-heading text-v2-xs uppercase tracking-[0.16em] text-v2-ink-300 hover:bg-v2-surface-800 hover:text-v2-ink-50 transition-colors"
            >
              Close
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {!rosterRows && teamOptions.length > 1 ? (
              <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                <span className="font-v2-heading text-[10px] uppercase tracking-[0.18em] text-v2-ink-500">
                  Team
                </span>
                <select
                  value={selectedTeam ?? ""}
                  onChange={(e) => {
                    setSelectedTeam((e.target.value || null) as Team | null);
                    setError(null);
                  }}
                  className="flex-1 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-2.5 py-1.5 font-v2-body text-v2-xs text-v2-ink-100 focus:border-v2-info-500 focus:outline-none"
                >
                  {teamOptions.map((id) => (
                    <option key={id} value={id}>
                      {formatTeamLabel(id)}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <span className="font-v2-heading text-v2-xs uppercase tracking-[0.16em] text-v2-info-300">
                {teamLabel}
              </span>
            )}
            <span
              className="font-v2-mono text-[10px] text-v2-ink-500"
              title="Student names are swapped with anonymous codes (A01, A02…) before calling Claude and restored locally."
            >
              FERPA-Safe Aliasing
            </span>
          </div>
        </div>

        {/* Input & Starters */}
        <div className="p-4 border-b border-v2-surface-800 space-y-2.5 bg-v2-surface-900/40">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void handleAsk();
            }}
          >
            <input
              type="text"
              className="flex-1 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-info-500 focus:outline-none"
              maxLength={260}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about attendance, PRs, gains, or draft a recap..."
              disabled={asking || loadingRoster}
            />
            <button
              type="submit"
              className="rounded-v2-sm bg-v2-info-600 px-4 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.16em] text-white hover:bg-v2-info-500 disabled:opacity-50 transition-colors"
              disabled={asking || loadingRoster || !question.trim()}
            >
              {loadingData ? "Syncing…" : asking ? "Thinking…" : "Ask"}
            </button>
          </form>

          <div className="flex flex-wrap gap-1.5">
            {STARTER_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => void handleAsk(prompt)}
                disabled={asking || loadingRoster}
                className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 px-2.5 py-1 font-v2-body text-[11px] text-v2-ink-300 hover:border-v2-info-500/60 hover:text-v2-ink-100 disabled:opacity-50 text-left transition-colors"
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
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {history.length === 0 ? (
            <div className="rounded-v2-md border border-dashed border-v2-surface-800 p-6 text-center space-y-1.5">
              <div className="font-v2-heading text-v2-xs uppercase tracking-[0.18em] text-v2-ink-300">
                Ask Anything About {teamLabel}
              </div>
              <p className="font-v2-body text-v2-xs text-v2-ink-500">
                Tap a quick prompt above or type a question about attendance, PR leaders, missing
                logs, or weekly parent updates.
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
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-v2-heading text-v2-xs uppercase tracking-[0.14em] text-v2-info-300">
                      {item.question}
                    </div>
                    <span className="font-v2-mono text-[10px] text-v2-ink-500 shrink-0">
                      {item.teamLabel}
                    </span>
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
                          {copiedId === item.id ? "Copied!" : "Copy"}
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
                        Review:
                      </span>
                      {mentionedAthletes.map((athlete) => (
                        <button
                          key={athlete.uid}
                          type="button"
                          onClick={() => {
                            onSelectAthleteUid(athlete.uid);
                            onClose();
                          }}
                          className="rounded-v2-sm border border-v2-info-600/40 bg-v2-info-600/10 px-2 py-0.5 font-v2-body text-[11px] text-v2-info-200 hover:bg-v2-info-600/25 transition-colors"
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
    </div>,
    document.body
  );
}
