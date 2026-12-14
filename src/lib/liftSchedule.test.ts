import { describe, expect, it } from "vitest";
import { getScheduledLift, scheduledDay } from "./liftSchedule";

describe("daily lift selection", () => {
  const tuesday = new Date(2026, 11, 15, 12);
  const thursday = new Date(2026, 11, 17, 12);

  it("uses the current training week for each weekday", () => {
    expect(getScheduledLift(undefined, 1, thursday)).toBe("deadlift");
    expect(getScheduledLift(undefined, 2, thursday)).toBe("bench");
    expect(getScheduledLift(undefined, 3, tuesday)).toBe("squat");
  });

  it("uses a coach's custom days in any order", () => {
    const schedule = [{ days: ["Friday - Bench", "Tuesday - Deadlift"] }];
    expect(getScheduledLift(schedule, 2, tuesday)).toBe("deadlift");
    expect(getScheduledLift(schedule, 1, thursday)).toBeNull();
  });

  it("does not invent a main lift for a recovery day", () => {
    const schedule = [{ days: ["Tuesday - Mobility"] }];
    expect(scheduledDay(schedule, 1, tuesday)).toBe("Tuesday - Mobility");
    expect(getScheduledLift(schedule, 1, tuesday)).toBeNull();
    expect(getScheduledLift([], 2, new Date(2026, 11, 13, 12))).toBeNull();
  });
});
