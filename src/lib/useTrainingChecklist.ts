import { useState } from "react";
import { useActiveAthlete } from "../context/ActiveAthleteContext";
import { useAuth } from "./auth";
import { getStoredTeamSelection } from "./db";

function readChecks(key: string): Set<string> {
  try {
    const rows: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (Array.isArray(rows)) return new Set(rows.filter(row => typeof row === "string"));
  } catch { /* Session storage can be unavailable. */ }
  return new Set();
}

// Tick marks are local to the current tab, date and athlete. They never create logged lifts.
export function useTrainingChecklist(page: "turf" | "accessory") {
  const { user } = useAuth();
  const { activeAthlete, isCoach } = useActiveAthlete();
  const key = JSON.stringify(["pl-training", page, new Date().toDateString(), user?.uid, isCoach ? activeAthlete?.uid : null, getStoredTeamSelection()]);
  const [state, setState] = useState(() => ({ key, checks: readChecks(key) }));
  const checks = state.key === key ? state.checks : readChecks(key);
  function toggle(id: string) {
    const next = new Set(checks);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setState({ key, checks: next });
    try { sessionStorage.setItem(key, JSON.stringify([...next])); } catch { /* Continue in memory. */ }
  }
  return { checks, toggle };
}
