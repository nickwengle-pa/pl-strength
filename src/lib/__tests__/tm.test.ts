import { describe, expect, it } from "vitest";
import { buildPlan } from "../plan";
import { estimate1RM, roundToPlate, warmupPercents, weekPercents } from "../tm";

describe("5/3/1 core math (tm.ts & plan.ts)", () => {
  it("returns standard 5/3/1 warmup percentages", () => {
    expect(warmupPercents()).toEqual([0.4, 0.5, 0.6]);
  });

  it("returns exact weekly working percentages for weeks 1, 2, and 3", () => {
    expect(weekPercents(1)).toEqual([0.65, 0.75, 0.85]);
    expect(weekPercents(2)).toEqual([0.7, 0.8, 0.9]);
    expect(weekPercents(3)).toEqual([0.75, 0.85, 0.95]);
  });

  it("computes Epley estimated 1RM accurately", () => {
    expect(estimate1RM(200, 5)).toBeCloseTo(233.3, 2);
    expect(estimate1RM(315, 1)).toBeCloseTo(325.4895, 3);
    expect(estimate1RM(135, 10)).toBeCloseTo(179.955, 3);
    expect(estimate1RM(200, 0)).toBe(200);
  });

  it("rounds weights to 5 lb increments in lb mode", () => {
    expect(roundToPlate(182, "lb", 5)).toBe(180);
    expect(roundToPlate(183, "lb", 5)).toBe(185);
    expect(roundToPlate(187.5, "lb", 2.5)).toBe(190);
  });

  it("rounds weights to custom or default 2.5 kg increments in kg mode", () => {
    expect(roundToPlate(101.2, "kg", 2.5)).toBe(100);
    expect(roundToPlate(101.3, "kg", 2.5)).toBe(102.5);
    expect(roundToPlate(101.3, "kg", 0)).toBe(102.5);
    expect(roundToPlate(101.3, "kg", 1)).toBe(101);
  });

  it("builds complete 6-set workout plans for each 5/3/1 week", () => {
    const w1 = buildPlan("bench", 1, "lb", 200);
    expect(w1).toHaveLength(6);
    expect(w1.slice(0, 3)).toEqual([
      { kind: "warmup", pct: 0.4, weight: 80, targetReps: 5 },
      { kind: "warmup", pct: 0.5, weight: 100, targetReps: 5 },
      { kind: "warmup", pct: 0.6, weight: 120, targetReps: 3 },
    ]);
    expect(w1.slice(3)).toEqual([
      { kind: "work", pct: 0.65, weight: 130, targetReps: 5 },
      { kind: "work", pct: 0.75, weight: 150, targetReps: 5 },
      { kind: "work", pct: 0.85, weight: 170, targetReps: 5 },
    ]);

    const w2 = buildPlan("squat", 2, "lb", 300);
    expect(w2.slice(3).map((r) => [r.weight, r.targetReps])).toEqual([
      [210, 3],
      [240, 3],
      [270, 3],
    ]);

    const w3 = buildPlan("deadlift", 3, "kg", 140);
    expect(w3.slice(3).map((r) => [r.weight, r.targetReps])).toEqual([
      [105, 5],
      [120, 3],
      [132.5, 1],
    ]);
  });
});
