import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  TEAM_DEFINITIONS,
  fb,
  formatTeamLabel,
  getTeamDefinition,
  getTeamGroup,
  getTeamGroupIds,
  isAdmin as checkIsAdmin,
  isCoach as checkIsCoach,
  listRoster,
  subscribeToRoleChanges,
  type Team,
  type TeamDefinition,
} from "../lib/db";
import { useAuth } from "../lib/auth";
import { useSeasons } from "../lib/useSeason";
import {
  buildReviewList,
  buildSeasonSheet,
  gridToCsv,
  isMidSeason,
  isSeasonError,
  lastSheetDate,
  leavingFromReview,
  loadRawSheet,
  loadSeasonArchive,
  localIsoDate,
  localMidnightMs,
  newRolloverId,
  resumeSeason,
  schoolYearOf,
  sheetToGrid,
  startSeason,
  suggestClosingLabel,
  suggestSeasonLabel,
  suggestStartDate,
  undoSeason,
  type PastSeason,
  type ReviewChoice,
  type ReviewPerson,
  type RolloverJournal,
  type SeasonArchive,
  type SeasonEntry,
  type SeasonPlan,
  type SeasonProgress,
} from "../lib/season";
import { ConfirmModal } from "../components/ConfirmModal";
import SeasonPlayerDialog from "../components/SeasonPlayerDialog";
import { archivedAttendance, archiveWindow } from "../lib/archiveHistory";

const DAY_MS = 24 * 60 * 60 * 1000;

const prettyDate = (iso?: string | null): string => {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

const rangeLabel = (past: PastSeason): string => {
  if (past.startDate && past.endDate) return `${prettyDate(past.startDate)} to ${prettyDate(past.endDate)}`;
  return prettyDate(past.endDate ?? past.startDate) || "";
};

const errorText = (err: unknown): string => {
  if (isSeasonError(err)) return err.message;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "unavailable" || code === "deadline-exceeded") {
    return "The connection dropped. Nothing is lost. Check the internet and press Try again.";
  }
  return `Something went wrong (${(err as Error)?.message ?? "unknown error"}). Nothing is lost. Press Try again.`;
};

const Eyebrow: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex items-center gap-3">
    <div className="h-px w-5 bg-v2-warn-600" />
    <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-warn-300">
      {children}
    </span>
  </div>
);

const Card: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => (
  <section
    className={`rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 shadow-v2-elev-1 ${
      className ?? ""
    }`}
  >
    {children}
  </section>
);

const smallButton =
  "min-h-touch rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-3 py-1.5 font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-100 transition duration-v2-quick hover:bg-v2-surface-800 disabled:cursor-not-allowed disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-v2-warn-500";

const CHOICE_LABEL: Record<ReviewChoice, string> = {
  returning: "Returning",
  graduated: "Graduated",
  left: "Left the team",
  moveUp: "Moving up to varsity",
};

const STEP_LABEL: Record<SeasonProgress["step"], string> = {
  journal: "Checking permission",
  sheet: "Saving last season and starting the new sheet",
  targetSheet: "Adding athletes who moved up to the varsity sheet",
  profiles: "Hiding athletes who are not returning",
  finish: "Finishing",
};

// ---------------------------------------------------------------------------
// Past season viewer
// ---------------------------------------------------------------------------

function ArchiveView({ archiveId, onClose }: { archiveId: string; onClose: () => void }) {
  const { seasons } = useSeasons();
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [archive, setArchive] = useState<SeasonArchive | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");

  useEffect(() => {
    let active = true;
    setState("loading");
    const database = fb.db;
    if (!database) {
      setState("error");
      return;
    }
    loadSeasonArchive(database, archiveId)
      .then((result) => {
        if (!active) return;
        setArchive(result);
        setState(result ? "ready" : "missing");
      })
      .catch(() => active && setState("error"));
    return () => {
      active = false;
    };
  }, [archiveId]);

  const range = useMemo(() => archive ? archiveWindow(archive, seasons.teams[archive.team]) : null, [archive, seasons]);
  const grid = useMemo(() => archive ? archivedAttendance(archive, range) : sheetToGrid(null), [archive, range]);
  const player = grid.rows.find((row) => row.id === playerId);

  const download = () => {
    if (!archive) return;
    const blob = new Blob([gridToCsv(grid)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${archive.team}-${archive.label}-attendance.csv`.replace(/[^a-zA-Z0-9._-]+/g, "-");
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <Card>
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-v2-surface-800 px-5 py-4">
        <div className="space-y-2">
          <Eyebrow>Past season</Eyebrow>
          <h2 className="font-v2-heading text-lg uppercase tracking-tight text-v2-ink-50">
            {archive ? `${formatTeamLabel(archive.team)} · ${archive.label}` : "Attendance"}
          </h2>
          {archive && (
            <p className="font-v2-body text-xs text-v2-ink-400">
              {grid.rows.length} athletes, {grid.dates.length} lift days. Select a name to view attendance and lift inputs.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          {state === "ready" && grid.rows.length > 0 && (
            <button type="button" className={smallButton} onClick={download}>
              Download spreadsheet
            </button>
          )}
          <button type="button" className={smallButton} onClick={onClose}>
            Close
          </button>
        </div>
      </header>
      <div className="px-5 py-4 font-v2-body text-sm text-v2-ink-300">
        {state === "loading" && <p>Loading…</p>}
        {state === "missing" && <p>This saved season could not be found.</p>}
        {state === "error" && <p>Could not load this season. Check the internet and try again.</p>}
        {state === "ready" && grid.rows.length === 0 && <p>Nobody was on this sheet.</p>}
        {state === "ready" && grid.rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse text-xs">
              <thead>
                <tr className="text-left text-v2-ink-400">
                  <th className="sticky left-0 bg-v2-surface-900 px-2 py-2 font-v2-heading uppercase tracking-[0.14em]">
                    Athlete
                  </th>
                  <th className="px-2 py-2 font-v2-heading uppercase tracking-[0.14em]">Gr</th>
                  <th className="px-2 py-2 text-right font-v2-heading uppercase tracking-[0.14em]">
                    Days
                  </th>
                  <th className="px-2 py-2 text-right font-v2-heading uppercase tracking-[0.14em]">
                    %
                  </th>
                  {grid.dates.map((date) => (
                    <th key={date} className="px-1 py-2 text-center font-v2-mono font-normal">
                      {date.slice(5).replace("-", "/")}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grid.rows.map((row) => (
                  <tr key={row.id} className="border-t border-v2-surface-800">
                    <td className="sticky left-0 whitespace-nowrap bg-v2-surface-900 px-2 text-v2-ink-50">
                      <button type="button" className="min-h-touch w-full text-left font-semibold underline decoration-v2-ink-500 underline-offset-4 hover:text-v2-accent-300"
                        aria-haspopup="dialog" onClick={() => setPlayerId(row.id)}>
                        {row.name}
                      </button>
                    </td>
                    <td className="px-2 py-1.5">{row.grade}</td>
                    <td className="px-2 py-1.5 text-right font-v2-mono tabular-nums">
                      {row.attended}
                    </td>
                    <td className="px-2 py-1.5 text-right font-v2-mono tabular-nums">
                      {row.percent == null ? "" : `${row.percent}%`}
                    </td>
                    {row.marks.map((mark, index) => (
                      <td
                        key={grid.dates[index]}
                        className={`px-1 py-1.5 text-center ${
                          mark ? "text-v2-success-400" : "text-v2-surface-700"
                        }`}
                      >
                        {mark ? "✓" : "·"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {archive && player && (
          <SeasonPlayerDialog key={player.id} archive={archive} row={player} dates={grid.dates}
            range={range} onClose={() => setPlayerId(null)} />
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Start wizard
// ---------------------------------------------------------------------------

type WizardProps = {
  definition: TeamDefinition;
  current: SeasonEntry | null;
  canMoveUp: boolean;
  moveUpTarget: Team | null;
  adminUid: string;
  onClose: () => void;
};

function StartWizard({ definition, current, canMoveUp, moveUpTarget, adminUid, onClose }: WizardProps) {
  const team = definition.id;
  const today = useMemo(() => localIsoDate(new Date()), []);
  const midSeason = isMidSeason(definition.sport, today);
  const juniorHigh = definition.level === "juniorHigh";
  // Freeze the mount-time snapshot of `current` and `canMoveUp` for this wizard
  // session. Without this, writing the team's new `startedAtMs` during step 1 of
  // a junior-high rollover flips `varsityReady` from true to false via live
  // `useSeasons()`, which would re-run the initial load effect mid-rollover and
  // reset the screen back to "details".
  const [initialCurrent] = useState(current);
  const [allowMoveUp] = useState(canMoveUp);

  const [step, setStep] = useState<"loading" | "details" | "roster" | "confirm" | "running" | "done">(
    "loading"
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Record<string, any> | null>(null);
  const [accounts, setAccounts] = useState<Array<{ uid: string; firstName?: string; lastName?: string }>>([]);
  const [staff, setStaff] = useState<string[]>([]);

  const [label, setLabel] = useState(() => suggestSeasonLabel(definition.sport, today));
  const [closingLabel, setClosingLabel] = useState(
    () => initialCurrent?.label ?? suggestClosingLabel(definition.sport, today)
  );
  const [startDate, setStartDate] = useState(() => {
    const suggested = suggestStartDate(definition.sport, today);
    // A second season has to begin after the first day of the current one.
    return initialCurrent && suggested <= initialCurrent.startDate ? today : suggested;
  });
  const [gradesAreLastYear, setGradesAreLastYear] = useState(false);
  const [people, setPeople] = useState<ReviewPerson[]>([]);

  const [plan, setPlan] = useState<SeasonPlan | null>(null);
  const [progress, setProgress] = useState<SeasonProgress | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<RolloverJournal | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const lastDate = useMemo(() => lastSheetDate(sheet), [sheet]);
  const sheetRows = useMemo(
    () => (Array.isArray(sheet?.athletes) ? (sheet?.athletes as Record<string, any>[]) : []),
    [sheet]
  );
  const hasGrades = sheetRows.some((row) => String(row?.grade ?? "").trim());
  const hasHistory = sheetRows.length > 0 || (Array.isArray(sheet?.dates) && sheet!.dates.length > 0);

  const rebuild = useCallback(
    (lastYear: boolean, rows: Record<string, any>[], list: typeof accounts) =>
      setPeople(
        buildReviewList({
          accounts: list,
          rows,
          gradesAreLastYear: lastYear,
          juniorHigh,
          canMoveUp: allowMoveUp,
        })
      ),
    [juniorHigh, allowMoveUp]
  );

  useEffect(() => {
    let active = true;
    const database = fb.db;
    if (!database) {
      setLoadError("The app is not connected to its database on this device.");
      return;
    }
    (async () => {
      try {
        const [raw, roster] = await Promise.all([loadRawSheet(database, team), listRoster()]);
        if (!active) return;
        const onTeam = roster.filter((row) => (row.teamScopes ?? []).includes(team));
        const isStaff = (roles?: string[]) =>
          !!roles?.some((role) => role === "coach" || role === "admin");
        const athletes = onTeam
          .filter((row) => !isStaff(row.roles))
          .map((row) => ({ uid: row.uid, firstName: row.firstName, lastName: row.lastName }));
        setStaff(
          onTeam
            .filter((row) => isStaff(row.roles))
            .map((row) => `${row.firstName ?? ""} ${row.lastName ?? ""}`.trim())
            .filter(Boolean)
        );
        const rows = Array.isArray(raw?.athletes) ? (raw!.athletes as Record<string, any>[]) : [];
        const last = lastSheetDate(raw);
        const guess =
          !!last &&
          rows.some((row) => String(row?.grade ?? "").trim()) &&
          schoolYearOf(last) < schoolYearOf(today);
        setSheet(raw);
        setAccounts(athletes);
        setGradesAreLastYear(guess);
        rebuild(guess, rows, athletes);
        setStep("details");
      } catch (err) {
        if (active) setLoadError(errorText(err));
      }
    })();
    return () => {
      active = false;
    };
  }, [team, today, rebuild]);

  const answerGrades = (lastYear: boolean) => {
    setGradesAreLastYear(lastYear);
    rebuild(lastYear, sheetRows, accounts);
  };

  const setChoice = (key: string, choice: ReviewChoice) =>
    setPeople((list) => list.map((person) => (person.key === key ? { ...person, choice } : person)));

  const detailsProblem = useMemo(() => {
    if (!label.trim()) return "Give the new season a name.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return "Pick the first day of the season.";
    if (startDate > today) return "The first day cannot be in the future.";
    if (initialCurrent && startDate <= initialCurrent.startDate) {
      return `The first day has to be after ${prettyDate(initialCurrent.startDate)}, when the ${initialCurrent.label} season began.`;
    }
    if (hasHistory && !closingLabel.trim()) return "Give last season a name.";
    return null;
  }, [label, startDate, today, initialCurrent, hasHistory, closingLabel]);

  const draftPlan = useMemo<SeasonPlan>(() => {
    const nowMs = Date.now();
    const leaving = leavingFromReview(people);
    return {
      team,
      rolloverId: newRolloverId(team, nowMs),
      label: label.trim(),
      startDate,
      startMs: /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? localMidnightMs(startDate) : 0,
      closingLabel: closingLabel.trim() || "Last season",
      today,
      nowMs,
      startedBy: adminUid,
      bumpGrades: gradesAreLastYear,
      moveUpTarget: leaving.some((person) => person.choice === "moveUp") ? moveUpTarget : null,
      leaving,
    };
    // A fresh id each time the confirm step opens is what we want.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step === "confirm", people, label, startDate, closingLabel, gradesAreLastYear]);

  const preview = useMemo(() => buildSeasonSheet(sheet, draftPlan), [sheet, draftPlan]);
  const counts = preview.counts;
  const returningNoRow = people.filter((p) => p.choice === "returning" && !p.onSheet).length;

  const run = async (toRun: SeasonPlan) => {
    const database = fb.db;
    if (!database) return;
    setPlan(toRun);
    setRunError(null);
    setProgress({ step: "journal" });
    setStep("running");
    try {
      const journal = await startSeason(database, toRun, setProgress);
      setResult(journal);
      setStep("done");
    } catch (err) {
      setRunError(errorText(err));
    }
  };

  const heading = (
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-v2-surface-800 px-5 py-4">
      <div className="space-y-2">
        <Eyebrow>Start a new season</Eyebrow>
        <h2 className="font-v2-heading text-lg uppercase tracking-tight text-v2-ink-50">
          {definition.label}
        </h2>
      </div>
      {step !== "running" && (
        <button type="button" className={smallButton} onClick={onClose}>
          {step === "done" ? "Done" : "Cancel"}
        </button>
      )}
    </header>
  );

  if (loadError) {
    return (
      <Card>
        {heading}
        <p className="px-5 py-4 font-v2-body text-sm text-v2-danger-300">{loadError}</p>
      </Card>
    );
  }

  return (
    <Card>
      {heading}
      <ConfirmModal
        isOpen={confirmOpen}
        title={`Start the ${draftPlan.label} season?`}
        message={`${definition.label}: last season's attendance is saved under Past seasons and the sheet starts fresh. You can undo this afterwards.`}
        confirmLabel="Start the season"
        variant="warning"
        onConfirm={() => void run(draftPlan)}
        onCancel={() => setConfirmOpen(false)}
      />
      <div className="space-y-5 px-5 py-4 font-v2-body text-sm text-v2-ink-300">
        {step === "loading" && <p>Loading the team…</p>}

        {step === "details" && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                  Name of the new season
                </span>
                <input
                  className="field-v2"
                  value={label}
                  maxLength={24}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </label>
              <label className="block space-y-1">
                <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                  First day of the new season
                </span>
                <input
                  type="date"
                  className="field-v2"
                  value={startDate}
                  max={today}
                  onChange={(event) => setStartDate(event.target.value)}
                />
              </label>
              {hasHistory && !initialCurrent && (
                <label className="block space-y-1">
                  <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                    Name for the season being saved
                  </span>
                  <input
                    className="field-v2"
                    value={closingLabel}
                    maxLength={24}
                    onChange={(event) => setClosingLabel(event.target.value)}
                  />
                </label>
              )}
            </div>
            <p className="text-xs text-v2-ink-400">
              {midSeason
                ? `This team is playing right now, so the first day is set to the start of its season. Attendance and lifts since ${prettyDate(
                    startDate
                  )} count toward the new season. Everything before is saved under Past seasons.`
                : `Attendance before ${prettyDate(
                    startDate
                  )} is saved under Past seasons, and "This season" views start on that day.`}
            </p>

            {hasGrades && lastDate && (
              <div className="space-y-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 p-4">
                <p className="text-v2-ink-50">
                  Are the grades on this sheet from last school year?
                </p>
                <p className="text-xs text-v2-ink-400">
                  The last lift day on the sheet was {prettyDate(lastDate)}. If yes, everyone goes up
                  a grade on the new sheet
                  {juniorHigh
                    ? " and last year's 8th graders are set to move up to varsity."
                    : " and last year's seniors are set to Graduated."}{" "}
                  You can change anyone on the next step.
                </p>
                <div className="flex flex-wrap gap-2">
                  {[
                    { value: true, text: "Yes, they are a grade older now" },
                    { value: false, text: "No, the grades are current" },
                  ].map((option) => (
                    <button
                      key={String(option.value)}
                      type="button"
                      aria-pressed={gradesAreLastYear === option.value}
                      onClick={() => answerGrades(option.value)}
                      className={`${smallButton} ${
                        gradesAreLastYear === option.value
                          ? "border-v2-warn-500 bg-v2-warn-600/20 text-v2-ink-50"
                          : ""
                      }`}
                    >
                      {option.text}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {detailsProblem && <p className="text-v2-warn-300">{detailsProblem}</p>}
            <div className="flex justify-end">
              <button
                type="button"
                className="btn-v2-primary"
                disabled={!!detailsProblem}
                onClick={() => setStep("roster")}
              >
                Next: check the roster
              </button>
            </div>
          </>
        )}

        {step === "roster" && (
          <>
            <p>
              Set anyone who is not coming back. Everyone else stays as they are, with their
              training maxes, week and cycle untouched.
            </p>
            {people.length === 0 ? (
              <p className="text-v2-ink-400">This team has no athletes yet.</p>
            ) : (
              <ul className="divide-y divide-v2-surface-800 rounded-v2-sm border border-v2-surface-800">
                {people.map((person) => (
                  <li
                    key={person.key}
                    className="flex flex-wrap items-center justify-between gap-2 bg-v2-surface-950 px-3 py-2"
                  >
                    <div>
                      <span className="text-v2-ink-50">{person.name}</span>
                      <span className="ml-2 text-xs text-v2-ink-500">
                        {person.grade ? `Grade ${person.grade}` : "No grade"}
                        {!person.hasAccount && " · not signed up in the app"}
                        {!person.onSheet && " · not on the attendance sheet"}
                      </span>
                    </div>
                    <select
                      aria-label={`What happens to ${person.name}`}
                      className={`min-h-touch rounded-v2-sm border bg-v2-surface-900 px-2 py-1 text-sm text-v2-ink-50 ${
                        person.choice === "returning"
                          ? "border-v2-surface-700"
                          : "border-v2-warn-500"
                      }`}
                      value={person.choice}
                      onChange={(event) => setChoice(person.key, event.target.value as ReviewChoice)}
                    >
                      <option value="returning">{CHOICE_LABEL.returning}</option>
                      <option value="graduated">{CHOICE_LABEL.graduated}</option>
                      <option value="left">{CHOICE_LABEL.left}</option>
                      {juniorHigh && allowMoveUp && (
                        <option value="moveUp">{CHOICE_LABEL.moveUp}</option>
                      )}
                    </select>
                  </li>
                ))}
              </ul>
            )}
            {staff.length > 0 && (
              <p className="text-xs text-v2-ink-500">
                Coaches are not part of this and are left alone: {staff.join(", ")}.
              </p>
            )}
            <div className="flex justify-between">
              <button type="button" className={smallButton} onClick={() => setStep("details")}>
                Back
              </button>
              <button type="button" className="btn-v2-primary" onClick={() => setStep("confirm")}>
                Next: review
              </button>
            </div>
          </>
        )}

        {step === "confirm" && (
          <>
            <p className="text-v2-ink-50">
              Here is what starting the {draftPlan.label} season will do for {definition.label}.
            </p>
            <ul className="space-y-2">
              {[
                counts.datesArchived > 0 || counts.rowsBefore > 0
                  ? `Saves the current attendance sheet (${counts.rowsBefore} athletes, ${counts.datesArchived + counts.datesCarried} lift days) under Past seasons as "${initialCurrent?.label ?? draftPlan.closingLabel}".`
                  : "There is no earlier attendance to save for this team.",
                `Starts a fresh sheet with ${counts.rowsKept} athletes${
                  counts.datesCarried > 0
                    ? ` and keeps the ${counts.datesCarried} lift days since ${prettyDate(startDate)}`
                    : ""
                }${gradesAreLastYear ? ", each one grade older" : ""}.`,
                counts.graduated + counts.left > 0
                  ? `Hides ${counts.graduated} graduated and ${counts.left} who left from rosters, sheets and counts. Coaches can still open their lifting history from the roster's "Graduated / left" view, and they can still sign in and see their own.`
                  : null,
                counts.movedUp > 0
                  ? `Moves ${counts.movedUp} up to ${formatTeamLabel(moveUpTarget)}: their row goes on the varsity sheet and their lifts follow them.`
                  : null,
                returningNoRow > 0
                  ? `${returningNoRow} returning athletes are not on the attendance sheet yet. They are added the usual way when they check in or a coach adds them.`
                  : null,
                "Does not change anyone's training maxes, week or cycle, and does not delete any lifts.",
                `"This season" views count lifts from ${prettyDate(startDate)}. "All time" still shows everything.`,
              ]
                .filter(Boolean)
                .map((line) => (
                  <li key={line as string} className="flex gap-3">
                    <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-v2-warn-600" />
                    <span>{line}</span>
                  </li>
                ))}
            </ul>
            <p className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 p-3 text-xs text-v2-ink-400">
              A phone or tablet that has not updated the app yet cannot save attendance for this
              team until it does. The app asks to update on its own; pressing Update is all it
              takes.
            </p>
            <div className="flex justify-between">
              <button type="button" className={smallButton} onClick={() => setStep("roster")}>
                Back
              </button>
              <button type="button" className="btn-v2-primary" onClick={() => setConfirmOpen(true)}>
                Start the {draftPlan.label} season
              </button>
            </div>
          </>
        )}

        {step === "running" && (
          <div className="space-y-3">
            {(Object.keys(STEP_LABEL) as SeasonProgress["step"][]).map((key) => {
              const order = Object.keys(STEP_LABEL);
              const at = progress ? order.indexOf(progress.step) : -1;
              const mine = order.indexOf(key);
              const state = mine < at ? "done" : mine === at ? (runError ? "error" : "now") : "todo";
              if (key === "targetSheet" && !plan?.moveUpTarget) return null;
              return (
                <div key={key} className="flex items-center gap-3">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      state === "done"
                        ? "bg-v2-success-500"
                        : state === "now"
                        ? "animate-pulse bg-v2-warn-500"
                        : state === "error"
                        ? "bg-v2-danger-500"
                        : "bg-v2-surface-700"
                    }`}
                  />
                  <span className={state === "todo" ? "text-v2-ink-500" : "text-v2-ink-50"}>
                    {STEP_LABEL[key]}
                    {key === "profiles" && state === "now" && progress?.total
                      ? ` (${progress.done ?? 0} of ${progress.total})`
                      : ""}
                  </span>
                </div>
              );
            })}
            {runError ? (
              <div className="space-y-3 rounded-v2-sm border border-v2-danger-600/60 bg-v2-danger-600/10 p-4">
                <p className="text-v2-ink-50">{runError}</p>
                <div className="flex gap-2">
                  <button type="button" className="btn-v2-primary" onClick={() => plan && void run(plan)}>
                    Try again
                  </button>
                  <button type="button" className={smallButton} onClick={onClose}>
                    Close
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-xs text-v2-ink-400">Keep this page open until it finishes.</p>
            )}
          </div>
        )}

        {step === "done" && result && (
          <div className="space-y-3">
            <p className="text-v2-ink-50">
              The {result.plan.label} season has started for {definition.label}.
            </p>
            <p>
              {result.counts?.rowsKept ?? 0} athletes are on the new sheet.
              {result.before?.hadArchive ? " Last season is saved under Past seasons." : ""}
              {(result.missingProfiles?.length ?? 0) > 0
                ? ` ${result.missingProfiles!.length} account(s) no longer existed and were skipped.`
                : ""}
            </p>
            <p className="text-xs text-v2-ink-400">
              If something looks wrong, use Undo on this team below. It puts the old sheet back and
              keeps anything added since.
            </p>
            <button type="button" className="btn-v2-primary" onClick={onClose}>
              Back to the teams
            </button>
          </div>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function SeasonV2() {
  const { user } = useAuth();
  const { seasons, ready } = useSeasons();
  const [params, setParams] = useSearchParams();
  const [admin, setAdmin] = useState(false);
  const [coach, setCoach] = useState(false);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [wizardTeam, setWizardTeam] = useState<Team | null>(null);
  const [busyTeam, setBusyTeam] = useState<Team | null>(null);
  const [notice, setNotice] = useState<{ team: Team; text: string; bad?: boolean } | null>(null);
  const [undoTarget, setUndoTarget] = useState<{ team: Team; entry: SeasonEntry } | null>(null);

  const archiveId = params.get("past");
  const openArchive = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set("past", id);
    else next.delete("past");
    setParams(next, { replace: true });
  };

  useEffect(() => {
    let active = true;
    Promise.all([checkIsCoach(), checkIsAdmin()])
      .then(([coachFlag, adminFlag]) => {
        if (!active) return;
        setCoach(coachFlag);
        setAdmin(adminFlag);
      })
      .catch(() => undefined)
      .finally(() => active && setRolesLoaded(true));
    const unsubscribe = subscribeToRoleChanges((roles) => {
      const adminFlag = roles.includes("admin");
      setAdmin(adminFlag);
      setCoach(adminFlag || roles.includes("coach"));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [user]);

  const finish = async (team: Team, rolloverId: string) => {
    const database = fb.db;
    if (!database) return;
    setBusyTeam(team);
    setNotice(null);
    try {
      await resumeSeason(database, rolloverId);
      setNotice({ team, text: "Finished. The season is started." });
    } catch (err) {
      setNotice({ team, text: errorText(err), bad: true });
    } finally {
      setBusyTeam(null);
    }
  };

  const finishUndo = async (team: Team, rolloverId: string, label: string) => {
    const database = fb.db;
    if (!database) return;
    setBusyTeam(team);
    setNotice(null);
    try {
      await undoSeason(database, rolloverId, getTeamGroupIds(team));
      setNotice({
        team,
        text: `The ${label} season was undone. The attendance sheet is back as it was, with anything added since.`,
      });
    } catch (err) {
      setNotice({ team, text: errorText(err), bad: true });
    } finally {
      setBusyTeam(null);
    }
  };

  const undo = async (team: Team, entry: SeasonEntry) => {
    await finishUndo(team, entry.rolloverId, entry.label);
  };

  const groups = useMemo(() => {
    const seen = new Set<string>();
    const out: TeamDefinition[][] = [];
    TEAM_DEFINITIONS.forEach((definition) => {
      const key = `${definition.sport}:${definition.program}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(
        getTeamGroup(definition.id)
          .slice()
          .sort((a, b) => (a.level === b.level ? 0 : a.level === "varsity" ? -1 : 1))
      );
    });
    return out;
  }, []);

  if (rolesLoaded && !coach) {
    return (
      <div className="min-h-screen bg-v2-surface-950 px-4 py-10 text-center font-v2-body text-v2-ink-300">
        This page is for coaches.
      </div>
    );
  }

  const wizardDefinition = wizardTeam ? getTeamDefinition(wizardTeam) : undefined;
  const varsityOf = (definition: TeamDefinition): TeamDefinition | undefined =>
    getTeamGroup(definition.id).find((candidate) => candidate.level === "varsity");
  // A junior-high team's movers go onto the varsity team's NEW sheet, so the
  // varsity team has to have been started since this team's own season began.
  const varsityReady = (definition: TeamDefinition): boolean => {
    if (definition.level !== "juniorHigh") return true;
    const varsity = varsityOf(definition);
    if (!varsity) return true;
    const varsityEntry = seasons.teams[varsity.id];
    const mine = seasons.teams[definition.id];
    return (
      !!varsityEntry &&
      !varsityEntry.activeRollover &&
      !varsityEntry.activeUndo &&
      varsityEntry.startedAtMs > (mine?.startedAtMs ?? 0)
    );
  };

  return (
    <div className="min-h-screen bg-v2-surface-950">
      <ConfirmModal
        isOpen={!!undoTarget}
        title={undoTarget ? `Undo the ${undoTarget.entry.label} season?` : ""}
        message={
          undoTarget
            ? `${formatTeamLabel(undoTarget.team)}: the attendance sheet goes back to how it was before the season was started, plus anything added since. Hidden athletes come back. Training maxes are not affected.`
            : ""
        }
        confirmLabel="Undo it"
        variant="danger"
        onConfirm={() => undoTarget && void undo(undoTarget.team, undoTarget.entry)}
        onCancel={() => setUndoTarget(null)}
      />
      <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        <header className="space-y-3 border-b border-v2-surface-800 pb-6">
          <Eyebrow>Team history</Eyebrow>
          <h1 className="font-v2-heading text-3xl uppercase tracking-tight text-v2-ink-50">
            Seasons
          </h1>
          <p className="font-v2-body text-sm text-v2-ink-300">
            {admin
              ? "Start a new season one team at a time. Last season's attendance is saved, the sheet starts fresh, and athletes who graduated or left are hidden. Training maxes and lifts are kept."
              : "Attendance from past seasons is saved here. Starting a new season needs the admin code."}
          </p>
        </header>

        {archiveId && coach && <ArchiveView key={archiveId} archiveId={archiveId} onClose={() => openArchive(null)} />}

        {wizardDefinition && user && (
          <StartWizard
            key={wizardDefinition.id}
            definition={wizardDefinition}
            current={seasons.teams[wizardDefinition.id] ?? null}
            canMoveUp={wizardDefinition.level === "juniorHigh" && varsityReady(wizardDefinition)}
            moveUpTarget={varsityOf(wizardDefinition)?.id ?? null}
            adminUid={user.uid}
            onClose={() => setWizardTeam(null)}
          />
        )}

        {!ready && <p className="font-v2-body text-sm text-v2-ink-400">Loading…</p>}

        {ready &&
          !wizardDefinition &&
          groups.map((group) => (
            <Card key={group[0].id}>
              <ul className="divide-y divide-v2-surface-800">
                {group.map((definition) => {
                  const entry = seasons.teams[definition.id] ?? null;
                  const unfinishedUndo = entry?.activeUndo ?? null;
                  const unfinished = !unfinishedUndo ? (entry?.activeRollover ?? null) : null;
                  const busy = busyTeam === definition.id;
                  const startedRecently =
                    !!entry && Date.now() - entry.startedAtMs < 30 * DAY_MS;
                  const blockedByVarsity = !varsityReady(definition);
                  const varsity = varsityOf(definition);
                  const past = (entry?.previous ?? []).filter((item) => item.archiveId);
                  return (
                    <li key={definition.id} className="space-y-3 px-5 py-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-1">
                          <h2 className="font-v2-heading text-base uppercase tracking-tight text-v2-ink-50">
                            {definition.label}
                          </h2>
                          <p className="font-v2-body text-xs text-v2-ink-400">
                            {unfinishedUndo
                              ? `Undoing the ${entry!.label} season was not finished.`
                              : unfinished
                              ? `The ${entry!.label} season was not finished starting.`
                              : entry
                              ? `${entry.label} season, since ${prettyDate(entry.startDate)}`
                              : "No season started yet"}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-v2-full border px-2.5 py-1 font-v2-heading text-[10px] uppercase tracking-[0.18em] ${
                              unfinished || unfinishedUndo
                                ? "border-v2-danger-600/60 bg-v2-danger-600/10 text-v2-danger-300"
                                : entry
                                ? "border-v2-success-600/60 bg-v2-success-600/10 text-v2-success-300"
                                : "border-v2-surface-700 bg-v2-surface-950 text-v2-ink-400"
                            }`}
                          >
                            {unfinishedUndo
                              ? "Needs to finish undoing"
                              : unfinished
                              ? "Needs to finish"
                              : entry
                              ? "Started"
                              : "Not started"}
                          </span>
                          {admin && unfinishedUndo && entry && (
                            <button
                              type="button"
                              className="btn-v2-primary"
                              disabled={busy}
                              onClick={() => void finishUndo(definition.id, unfinishedUndo, entry.label)}
                            >
                              {busy ? "Working…" : "Finish undoing"}
                            </button>
                          )}
                          {admin && unfinished && (
                            <button
                              type="button"
                              className="btn-v2-primary"
                              disabled={busy}
                              onClick={() => void finish(definition.id, unfinished)}
                            >
                              {busy ? "Working…" : "Finish starting"}
                            </button>
                          )}
                          {admin && !unfinished && !unfinishedUndo && (!entry || !startedRecently) && (
                            <button
                              type="button"
                              className={entry ? smallButton : "btn-v2-primary"}
                              disabled={busy || blockedByVarsity}
                              onClick={() => {
                                setNotice(null);
                                setWizardTeam(definition.id);
                              }}
                            >
                              {entry ? "Start the next season" : "Start new season"}
                            </button>
                          )}
                          {admin && entry && !unfinishedUndo && (
                            <button
                              type="button"
                              className={smallButton}
                              disabled={busy}
                              onClick={() => setUndoTarget({ team: definition.id, entry })}
                            >
                              {busy && !unfinished ? "Working…" : "Undo"}
                            </button>
                          )}
                        </div>
                      </div>
                      {admin && blockedByVarsity && !unfinished && !unfinishedUndo && (!entry || !startedRecently) && varsity && (
                        <p className="font-v2-body text-xs text-v2-ink-500">
                          Start {varsity.label} first, so athletes moving up have a varsity sheet
                          to go to.
                        </p>
                      )}
                      {notice?.team === definition.id && (
                        <p
                          className={`font-v2-body text-sm ${
                            notice.bad ? "text-v2-danger-300" : "text-v2-success-300"
                          }`}
                        >
                          {notice.text}
                        </p>
                      )}
                      {past.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-v2-heading text-[10px] uppercase tracking-[0.18em] text-v2-ink-500">
                            Past seasons
                          </span>
                          {past
                            .slice()
                            .reverse()
                            .map((item) => (
                              <button
                                key={item.archiveId as string}
                                type="button"
                                className={smallButton}
                                title={rangeLabel(item)}
                                onClick={() => openArchive(item.archiveId)}
                              >
                                {item.label}
                              </button>
                            ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          ))}

        <p className="font-v2-body text-xs text-v2-ink-500">
          <Link to="/attendance" className="underline hover:text-v2-ink-300">
            Back to attendance
          </Link>
        </p>
      </div>
    </div>
  );
}
