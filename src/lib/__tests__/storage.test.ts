import { beforeEach, describe, expect, it } from "vitest";
import { loadProfile, saveProfile } from "../storage";

describe("localStorage profile persistence (storage.ts)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("returns null when no profile is stored", () => {
    expect(loadProfile()).toBeNull();
  });

  it("saves and reloads valid week/cycle/lift maps", () => {
    saveProfile({
      firstName: "Sam",
      currentWeek: 2,
      currentCycle: 3.9,
      liftWeeks: { bench: 1, squat: 3, deadlift: 99 },
      liftCycles: { bench: 4, squat: 0, deadlift: 2.7 },
    });

    const loaded = loadProfile();
    expect(loaded).toEqual({
      firstName: "Sam",
      currentWeek: 2,
      currentCycle: 3,
      liftWeeks: { bench: 1, squat: 3 },
      liftCycles: { bench: 4, deadlift: 2 },
    });
  });

  it("strips invalid week and cycle fields on load", () => {
    localStorage.setItem(
      "pl.profile.v1",
      JSON.stringify({
        firstName: "Pat",
        currentWeek: 5,
        currentCycle: -1,
        liftWeeks: { bench: 0 },
        liftCycles: { squat: "bad" },
      })
    );

    expect(loadProfile()).toEqual({ firstName: "Pat" });
  });

  it("recovers gracefully from corrupt JSON", () => {
    localStorage.setItem("pl.profile.v1", "{not-valid-json");
    expect(loadProfile()).toBeNull();
  });
});
