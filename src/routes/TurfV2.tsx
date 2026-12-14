import { useTrainingChecklist } from "../lib/useTrainingChecklist";
import React, { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  subscribeProgramOutline,
  type ProgramOutlineRecord,
} from "../lib/db";

const DEFAULT_WARMUP = [
  "Jog in place 3-4 minutes",
  "Jumping jacks 1 minute",
  "Kickbacks",
  "Walking knee tucks",
  "Frankensteins",
  "Alternating side squats",
  "Inchworms",
  "Hip flexor (static)",
];

const DEFAULT_PLYOMETRICS = [
  "2 foot pogo jumps",
  "1 foot pogo jumps",
  "Ski jumps (land with little time on ground as possible)",
  "Jumps (no more than 20 per session)",
];

const DEFAULT_PLYO_DAYS = [
  "Monday - Broad jumps",
  "Tuesday - Box jumps",
  "Thursday - 1/2 broad 1/2 box",
];

const DEFAULT_HIP_MOBILITY = {
  note: "Follow along with the video for 3 sets of 8 per movement.",
  url: "https://youtube.com/shorts/O3Dudt2-OQ4?si=B5WIiAZfI0OaBBQF",
  embed: "https://www.youtube.com/embed/O3Dudt2-OQ4",
};

export default function TurfV2() {
  const navigate = useNavigate();
  const [record, setRecord] = useState<ProgramOutlineRecord | null>();
  useEffect(() => subscribeProgramOutline(setRecord), []);
  const { checks, toggle } = useTrainingChecklist("turf");
  if (record === undefined) return <p role="status" className="training-page">Loading…</p>;
  const warmup = record?.turfWarmup?.length ? record.turfWarmup : DEFAULT_WARMUP;
  const plyos = record?.plyometrics?.length ? record.plyometrics : DEFAULT_PLYOMETRICS;
  const days = record?.plyoDays?.length ? record.plyoDays : DEFAULT_PLYO_DAYS;
  const hip = record?.hipMobility;
  const weekday = new Date().toLocaleDateString("en-US", { weekday: "long" });
  const today = days.find(day => day.toLowerCase().includes(weekday.toLowerCase()));
  function list(title: string, items: string[]) {
    const ids = items.map((item,i) => JSON.stringify([title,i,item]));
    return <section className="mt-6">
      <div className="flex justify-between items-center gap-2">
        <h2>{title}</h2>
        <span className="text-v2-ink-400 text-sm" aria-live="polite">{ids.filter(id => checks.has(id)).length} of {ids.length} done</span>
      </div>
      {items.map((item,i) => {
        const id = ids[i], checked = checks.has(id);
        return <button type="button" key={id} className="list-row" aria-pressed={checked} onClick={() => toggle(id)}>
          <span aria-hidden="true" className="tick">{checked && "✓"}</span>{item}
        </button>;
      })}
    </section>;
  }
  return <div className="training-page">
    <div className="flex items-center gap-3"><button type="button" onClick={() => navigate(-1)} aria-label="Go back" className="min-h-touch px-4 border border-v2-surface-700 rounded-v2-sm">←</button>
      <div><p className="label-sm">{weekday} · Before lifting</p><h1>Turf warmup</h1></div>
    </div>
    {list("Dynamic warmup",warmup)}
    {list("Plyometrics",plyos)}
    <details className="my-4">
      <summary className="font-semibold py-3 cursor-pointer">{today ?? "Daily plyometrics schedule"}</summary>
      <ul className="text-v2-ink-300 space-y-2 mb-2">{days.map((day,i) => <li key={i}>{day}</li>)}</ul>
    </details>
    <section>
      <h2>Hip mobility</h2>
      <p className="text-v2-ink-300 my-3">{hip?.note || DEFAULT_HIP_MOBILITY.note}</p>
      <iframe className="block w-full max-w-sm aspect-[9/16] mx-auto bg-v2-surface-800" src={hip?.embed || DEFAULT_HIP_MOBILITY.embed} title="Hip Mobility Video" loading="lazy" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowFullScreen />
      <a href={hip?.url || DEFAULT_HIP_MOBILITY.url} target="_blank" rel="noopener noreferrer" className="block text-center py-4 underline underline-offset-4 font-semibold">Open in YouTube</a>
    </section>
    <button type="button" className="btn-v2-primary w-full" onClick={() => navigate("/")}>Back to lifts</button>
  </div>;
}
