import { useTrainingChecklist } from "../lib/useTrainingChecklist";
import { useActiveAthlete } from "../context/ActiveAthleteContext";
import { getScheduledLift, LIFT_NAMES } from "../lib/liftSchedule";
import type { Lift } from "../lib/db";
import React, { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  subscribeProgramOutline,
  loadProfileRemote,
  ensureAnon,
  type ProgramOutlineRecord,
  type ProgramOutlineAccessory,
} from "../lib/db";

const DEFAULT_SQUAT_ACCESSORY: ProgramOutlineAccessory[] = [
  { name: "Good Mornings", prescription: "5 x 10-20" },
  { name: "Bulgarian Split Squats", prescription: "5 x 10-20" },
  { name: "Spiderman Pushups", prescription: "5 x 15" },
  { name: "Assisted Pullups", prescription: "5 x 10-20" },
];

const DEFAULT_BENCH_ACCESSORY: ProgramOutlineAccessory[] = [
  { name: "Military", prescription: "5 x 10-20" },
  { name: "Skull Crushers", prescription: "5 x 10-20" },
  { name: "Lat Pulldown", prescription: "5 x 10-20" },
  { name: "Assisted Pullups", prescription: "5 x 10-20" },
];

const DEFAULT_DEADLIFT_ACCESSORY: ProgramOutlineAccessory[] = [
  { name: "Norwegian Curls", prescription: "5 x 10-20" },
  { name: "Goblet Squat", prescription: "5 x 10-20" },
  { name: "Hanging Leg Raise", prescription: "5 x 20" },
  { name: "Alternating Lunge", prescription: "5 x 20" },
];

export default function AccessoryV2() {
  const navigate = useNavigate();
  const [record, setRecord] = useState<ProgramOutlineRecord | null>();
  useEffect(() => subscribeProgramOutline(setRecord), []);
  const location = useLocation();
  const { activeAthlete, isCoach } = useActiveAthlete();
  const athleteUid = isCoach ? activeAthlete?.uid : undefined;
  const [currentWeek, setCurrentWeek] = useState(1);
  const [selected, setSelected] = useState<Lift | null>(() => {
    const lift = location.state?.lift;
    return lift === "squat" || lift === "bench" || lift === "deadlift" ? lift : null;
  });
  const { checks, toggle } = useTrainingChecklist("accessory");
  useEffect(() => {
    let active = true;
    ensureAnon().then(() => loadProfileRemote(athleteUid))
      .then(p => { if (active) setCurrentWeek(p?.currentWeek ?? 1); })
      .catch(e => console.debug("Could not load profile", e));
    return () => { active = false; };
  }, [athleteUid]);
  if (record === undefined) return <p role="status" className="training-page">Loading…</p>;
  const today = getScheduledLift(record?.liftWeeks, currentWeek);
  const lift = selected ?? today ?? "squat";
  const exercises = {
    squat: record?.squatAccessory?.length ? record.squatAccessory : DEFAULT_SQUAT_ACCESSORY,
    bench: record?.benchAccessory?.length ? record.benchAccessory : DEFAULT_BENCH_ACCESSORY,
    deadlift: record?.deadliftAccessory?.length ? record.deadliftAccessory : DEFAULT_DEADLIFT_ACCESSORY,
  };
  const lifts: Lift[] = ["squat", "bench", "deadlift"];
  return <div className="training-page">
    <div className="flex items-center gap-3 mb-5"><button type="button" onClick={() => navigate(-1)} aria-label="Go back" className="min-h-touch px-4 border border-v2-surface-700 rounded-v2-sm">←</button>
      <div><p className="label-sm">After the main lift</p><h1>Accessory work</h1></div>
    </div>
    <div className="accessory-tabs" role="group" aria-label="Main lift">
      {lifts.map(l => <button type="button" key={l} className="capitalize" aria-pressed={l===lift} onClick={() => setSelected(l)}>{l}</button>)}
    </div>
    <p className="text-sm text-v2-ink-400 mt-4">
      {today && <span className="block font-semibold">Today · {LIFT_NAMES[today]} · Week {currentWeek}</span>}
      Tap a set to check it off for today. Tap again to undo.
    </p>
    <ul>{exercises[lift].map(({ name, prescription }, index) => {
      const title = name?.trim() || "Exercise " + (index + 1);
      const n = Number(prescription?.trim().match(/^([0-9]{1,2})[ ]*(?:[x×]|sets?)/i)?.[1]);
      const count = n > 0 && n <= 20 ? n : null;
      const id = JSON.stringify([lift,index,name,prescription]);
      return <li key={id} className="py-4 border-b border-v2-surface-800">
        <div className="flex justify-between gap-3 items-baseline"><h3 className="font-bold text-base">{title}</h3><span className="text-v2-ink-400 text-sm text-right">{prescription}</span></div>
        <div className="accessory-sets">{Array.from({ length: count ?? 1 }, (_,i) => {
          const key = id+i, checked = checks.has(key);
          return <button type="button" key={key} onClick={() => toggle(key)} aria-pressed={checked} aria-label={title+(count ? " set "+(i+1) : " complete")}>
            {checked ? "✓" : count ? i+1 : "Done"}
          </button>;
        })}</div>
      </li>;
    })}</ul>
    <button type="button" className="btn-v2-primary w-full mt-5" onClick={() => navigate("/")}>Back to lifts</button>
    <details className="mt-4">
      <summary className="font-semibold cursor-pointer py-3">View all accessories</summary>
      {lifts.map(l => <div key={l} className="my-4">
        <h2>{LIFT_NAMES[l]}</h2>
        {exercises[l].map((item,i) => <div key={i} className="list-row justify-between">
          <span>{item.name || "Exercise "+(i+1)}</span><span className="text-v2-ink-400 text-right">{item.prescription}</span>
        </div>)}
      </div>)}
    </details>
  </div>;
}
