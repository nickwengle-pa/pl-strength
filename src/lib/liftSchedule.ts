import type { Lift, ProgramOutlineRecord } from "./db";

export const DEFAULT_LIFT_WEEKS = [
  { week: "Week 1", days: ["Monday - Squat", "Tuesday - Bench", "Thursday - Deadlift"] },
  { week: "Week 2", days: ["Monday - Squat", "Tuesday - Bench", "Thursday - Bench"] },
  { week: "Week 3", days: ["Monday - Bench", "Tuesday - Squat", "Thursday - Deadlift"] },
];

export const LIFT_NAMES: Record<Lift, string> = {
  bench: "Bench press", squat: "Squat", deadlift: "Deadlift",
};

export function scheduledDay(weeks: ProgramOutlineRecord["liftWeeks"], currentWeek = 1, today = new Date()) {
  const schedule = weeks?.length ? weeks : DEFAULT_LIFT_WEEKS;
  const index = Math.max(0, currentWeek - 1) % schedule.length;
  const weekday = today.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
  const days = schedule[index]?.days ?? DEFAULT_LIFT_WEEKS[index]?.days ?? [];
  return days.find(day => day.toLowerCase().includes(weekday));
}

export function getScheduledLift(weeks: ProgramOutlineRecord["liftWeeks"], currentWeek = 1, today = new Date()): Lift | null {
  const day = scheduledDay(weeks, currentWeek, today)?.toLowerCase();
  return (["squat", "bench", "deadlift"] as const).find(lift => day?.includes(lift)) ?? null;
}
