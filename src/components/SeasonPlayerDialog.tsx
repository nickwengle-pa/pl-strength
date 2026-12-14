import React, { useEffect, useRef, useState } from "react";
import { fb, formatTeamLabel, listRoster, type RosterEntry, type SessionRecord, type SessionSet } from "../lib/db";
import { archivedAthleteUid, loadArchivedLifts, type SeasonWindow } from "../lib/archiveHistory";
import { isIsoDate, localMidnightMs, type ArchiveGridRow, type SeasonArchive } from "../lib/season";

type Props = {
  archive: SeasonArchive;
  range: SeasonWindow | null;
  row: ArchiveGridRow;
  dates: string[];
  onClose: () => void;
};

const dateLabel = (time: number) => new Date(time).toLocaleDateString(undefined, {
  month: "short", day: "numeric", year: "numeric",
});

function SetList({ title, sets, unit }: { title: string; sets: SessionSet[]; unit: string }) {
  if (!sets.length) return null;
  return (
    <div className="mt-3">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-v2-ink-400">{title}</h4>
      {sets.map((set, index) => (
        <div key={index} className="flex flex-wrap items-center justify-between gap-x-3 border-b border-v2-surface-800 py-2 tabular-nums">
          <span>Set {index + 1}{set.pct > 0 ? ` · ${Math.round(set.pct * (set.pct <= 1 ? 100 : 1))}%` : ""}</span>
          <strong>{set.weight} {unit} × {set.reps}</strong>
          <span className={set.status === "F" ? "text-v2-warn-300" : "text-v2-ink-300"}>
            {set.status === "S" ? "Completed" : set.status === "F"
              ? set.actualReps == null ? "Missed" : `${set.actualReps} completed`
              : "Unmarked"}
          </span>
        </div>
      ))}
    </div>
  );
}

function LiftEntry({ session: s, newest }: { session: SessionRecord; newest: boolean }) {
  const hasSets = s.warmups.length + s.work.length > 0;
  const unit = s.unit || "lb";
  return (
    <details open={newest} className="border-b border-v2-surface-700">
      <summary className="cursor-pointer py-3">
        <span className="font-semibold capitalize">{s.lift}</span>
        {s.type === "remax" && " · Max test"}
        {s.pr && <span className="ml-2 font-bold text-v2-success-400">PR</span>}
        <span className="ml-2 text-xs text-v2-ink-300">{dateLabel(s.createdAt!)}</span>
        <span className="mt-1 block text-xs text-v2-ink-300">
          Cycle {s.cycle} · Week {s.week}
          {s.amrap.reps > 0 && ` · ${s.amrap.weight} ${unit} × ${s.amrap.reps}`}
        </span>
      </summary>
      <div className="pb-4 text-sm">
        <div className="flex flex-wrap gap-x-6 gap-y-1 bg-v2-surface-950 px-3 py-2 tabular-nums">
          <span>Training max <strong>{s.tm > 0 ? `${s.tm} ${unit}` : "—"}</strong></span>
          <span>Est. 1RM <strong>{s.est1rm > 0 ? `${s.est1rm} ${unit}` : "—"}</strong></span>
        </div>
        <SetList title="Warmup sets" sets={s.warmups} unit={unit} />
        <SetList title="Working sets" sets={s.work} unit={unit} />
        {s.amrap.reps > 0 && (
          <p className="mt-3">{hasSets ? "AMRAP" : "Lift"} <strong>{s.amrap.weight} {unit} × {s.amrap.reps}</strong></p>
        )}
        {s.note && <p className="mt-3 whitespace-pre-wrap break-words text-v2-ink-200">{s.note}</p>}
        {!s.team && <p className="mt-2 text-xs text-v2-ink-400">No team was recorded for this lift.</p>}
      </div>
    </details>
  );
}

function LiftInputs({ archive, row, range }: Pick<Props, "archive" | "row" | "range">) {
  const linkedUid = archivedAthleteUid(archive, row.id);
  const [uid, setUid] = useState(linkedUid);
  const [roster, setRoster] = useState<RosterEntry[] | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!range || failed) return;
    let active = true;
    const load = async () => {
      if (!fb.db) throw new Error("Database unavailable");
      if (!uid) {
        const rows = await listRoster({ includeInactive: true });
        if (active) setRoster(rows.filter((r) => !r.roles?.some((role) => role === "coach" || role === "admin"))
          .sort((a, b) => (a.lastName ?? "").localeCompare(b.lastName ?? "")));
        return;
      }
      const lifts = await loadArchivedLifts(fb.db, uid, archive.team, range);
      if (active) setSessions(lifts);
    };
    load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [uid, range, archive.team, failed]);

  if (!range) return <p>This archive has no usable season dates for finding lifts.</p>;

  return (
    <>
      {!linkedUid && (
        <label className="mb-3 block space-y-2 text-v2-ink-300">
          <span>This attendance row has no account link. Choose the athlete for this view only.</span>
          <select className="field-v2 w-full" value={uid ?? ""} disabled={!roster}
            onChange={(e) => { setFailed(false); setSessions(null); setUid(e.target.value || null); }}>
            <option value="">{roster ? "Select an athlete" : "Loading roster…"}</option>
            {roster?.map((r) => (
              <option key={r.uid} value={r.uid}>{r.lastName}, {r.firstName} · {formatTeamLabel(r.team)}</option>
            ))}
          </select>
        </label>
      )}
      {failed ? (
        <p role="alert">Could not load the records. <button type="button" className="underline" onClick={() => setFailed(false)}>Try again</button></p>
      ) : !uid ? null : !sessions ? (
        <p role="status">Loading lift inputs…</p>
      ) : !sessions.length ? (
        <p>No lifts were logged for this team and season.</p>
      ) : (
        <>
          <p className="text-xs text-v2-ink-400">{sessions.length} {sessions.length === 1 ? "entry" : "entries"} · Newest first</p>
          {sessions.map((session, i) => <LiftEntry key={session.id} session={session} newest={i === 0} />)}
        </>
      )}
    </>
  );
}

export default function SeasonPlayerDialog({ archive, row, dates, range, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<"Attendance" | "Lift Inputs">("Attendance");
  const [openedLifts, setOpenedLifts] = useState(false);
  useEffect(() => {
    const node = dialog.current!;
    const previous = document.body.style.overflow;
    node.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      node.close();
      document.body.style.overflow = previous;
    };
  }, []);

  return (
    <dialog ref={dialog} aria-labelledby="season-player-title"
      className="m-auto w-[94vw] max-w-lg overflow-hidden rounded-v2-lg border border-v2-surface-700 bg-v2-surface-900 p-0 font-v2-body text-v2-ink-50 shadow-2xl backdrop:bg-black/75"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === dialog.current) onClose(); }}>
      <div className="flex max-h-[85dvh] flex-col">
        <header className="shrink-0 border-b border-v2-surface-700 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs text-v2-ink-300">{formatTeamLabel(archive.team)} · {archive.label}</p>
              <h2 id="season-player-title" className="mt-1 break-words font-v2-heading text-2xl uppercase">{row.name}</h2>
            </div>
            <button type="button" onClick={onClose} className="min-h-touch px-2 text-sm font-semibold">Close</button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-1" role="group" aria-label="Season details">
            {(["Attendance", "Lift Inputs"] as const).map((label) => (
              <button type="button" key={label} aria-pressed={view === label}
                onClick={() => { setView(label); if (label === "Lift Inputs") setOpenedLifts(true); }}
                className={`min-h-touch rounded-v2-sm font-v2-heading uppercase tracking-wide ${view === label ? "bg-v2-accent-700 text-white" : "bg-v2-surface-800 text-v2-ink-300"}`}>
                {label}
              </button>
            ))}
          </div>
        </header>
        <section hidden={view !== "Attendance"} aria-label="Attendance" className="overflow-y-auto overscroll-contain p-4 text-sm">
          <p className="mb-3 flex items-baseline justify-between gap-3">
            <span><strong className="font-v2-heading text-2xl">{row.attended} / {dates.length}</strong> days attended</span>
            {row.percent != null && <strong className="text-xl tabular-nums">{row.percent}%</strong>}
          </p>
          {!dates.length && <p>No attendance dates were recorded.</p>}
          {dates.map((date, i) => {
            const key = archive.sheet.sessionSelections?.[row.id]?.[date];
            const slots = archive.sheet.sessionsByDate?.[date];
            const slot = key && Array.isArray(slots) ? slots.find((s) => s?.key === key)?.label : null;
            return (
              <div key={date} className="flex items-center justify-between gap-2 border-t border-v2-surface-800 py-2">
                <span>{isIsoDate(date) ? dateLabel(localMidnightMs(date)) : date}
                  {slot && <span className="block text-xs text-v2-ink-400">{String(slot)}</span>}
                </span>
                <span className={row.marks[i] ? "text-v2-success-400" : "text-v2-ink-400"}>{row.marks[i] ? "Present" : "Not marked"}</span>
              </div>
            );
          }).reverse()}
        </section>
        <section hidden={view !== "Lift Inputs"} aria-label="Lift inputs" className="overflow-y-auto overscroll-contain p-4 text-sm">
          {openedLifts && <LiftInputs archive={archive} row={row} range={range} />}
        </section>
      </div>
    </dialog>
  );
}
