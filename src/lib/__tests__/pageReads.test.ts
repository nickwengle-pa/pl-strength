import { describe, expect, it, vi, beforeEach } from "vitest";
import { createReadCache } from "../db/readCache";
import { fetchAthleteSessions, listRoster, loadProfileRemote, recentSessions, saveSession, updateSession, deleteSession, resetRoleCache, type SessionPayload } from "../db";

const fake = vi.hoisted(() => ({
  db: {}, auth: { currentUser: { uid: "staff" } },
  docs: vi.fn(), one: vi.fn(),
}));

vi.mock("../firebase", () => ({ tryInitFirebase: () => fake }));
vi.mock("firebase/firestore", async (original) => ({
  ...await original<typeof import("firebase/firestore")>(),
  collection: (_db: unknown, ...parts: string[]) => parts.join("/"),
  collectionGroup: (_db: unknown, name: string) => name,
  doc: (_db: unknown, ...parts: string[]) => parts.join("/"),
  query: (path: string) => path,
  getDocs: fake.docs,
  getDoc: fake.one,
  addDoc: vi.fn(), updateDoc: vi.fn(), deleteDoc: vi.fn(),
}));

const lift: SessionPayload = {
  team: "football-varsity", lift: "bench", unit: "lb", cycle: 1, week: 1,
  tm: 100, est1rm: 120, amrap: { weight: 85, reps: 12 }, warmups: [], work: [],
};
const snapshot = (id: string, data: object) => ({
  id, data: () => data, exists: () => true, ref: { path: `athletes/${id}/profile/main` },
});

describe("shared page reads", () => {
  beforeEach(() => {
    resetRoleCache();
    fake.docs.mockResolvedValue({ docs: [
      snapshot("v", lift), snapshot("jh", { ...lift, team: "football-junior-high" }),
      snapshot("legacy", { ...lift, team: null }), snapshot("s", { ...lift, lift: "squat" }),
    ] });
  });

  it("reads roster profiles and staff classifications in two queries for any team size", async () => {
    fake.docs.mockImplementation(async (path: string) => ({ docs: path === "roles"
      ? [snapshot("staff", { roles: ["coach"] })]
      : Array.from({ length: 60 }, (_, i) => snapshot(i ? String(i) : "staff", { team: "varsity" })) }));
    const [all, active] = await Promise.all([listRoster({ includeInactive: true }), listRoster()]);
    expect(all).toHaveLength(60);
    expect(active[0].roles).toEqual(["coach"]);
    expect(active[1].roles).toEqual([]);
    expect(fake.docs).toHaveBeenCalledTimes(2);
    expect(fake.one).not.toHaveBeenCalled();
  });

  it("collapses concurrent profile reads but rechecks the next time", async () => {
    fake.one.mockResolvedValue(snapshot("staff", { tm: { bench: 125 } }));
    await Promise.all([loadProfileRemote("staff"), loadProfileRemote("staff")]);
    expect(fake.one).toHaveBeenCalledTimes(1);
    await loadProfileRemote("staff");
    expect(fake.one).toHaveBeenCalledTimes(2);
  });

  it("uses one window across charts without mixing lifts or teams, including untagged history", async () => {
    const [bench, squat] = await Promise.all([
      recentSessions("bench", 50, "a", "football-varsity"),
      recentSessions("squat", 50, "a", "football-varsity"),
      recentSessions("deadlift", 50, "a", "football-varsity"),
    ]);
    expect(bench.map((s) => s.id)).toEqual(["v", "legacy"]);
    expect(squat.map((s) => s.id)).toEqual(["s"]);
    expect((await recentSessions("bench", 50, "a", "football-junior-high")).map((s) => s.id)).toEqual(["jh", "legacy"]);
    expect(fake.docs).toHaveBeenCalledTimes(1);
    await fetchAthleteSessions("b", 150);
    expect(fake.docs).toHaveBeenCalledTimes(2);
  });

  it("refreshes activity immediately on saves, edits, deletes and sign-out", async () => {
    const read = () => fetchAthleteSessions("a", 12);
    await read();
    await read();
    expect(fake.docs).toHaveBeenCalledTimes(1);
    await saveSession(lift, "a");
    await read();
    await updateSession("a", "v", { note: "edited" });
    await read();
    await deleteSession("a", "v");
    await read();
    resetRoleCache();
    await read();
    expect(fake.docs).toHaveBeenCalledTimes(5);
  });

  it("does not cache duplicate checks or failures", async () => {
    await recentSessions("bench", 25, "a");
    await recentSessions("bench", 25, "a");
    fake.docs.mockRejectedValueOnce(new Error("offline"));
    expect(await fetchAthleteSessions("a", 12)).toEqual([]);
    expect(await fetchAthleteSessions("a", 12)).toHaveLength(4);
    expect(fake.docs).toHaveBeenCalledTimes(4);
  });

  it("isolates users and ignores late completions after invalidation or expiry", async () => {
    const cache = createReadCache<number>();
    const owner = {};
    let resolve!: (n: number) => void;
    const old = cache.read(owner, "a", () => new Promise<number>((done) => { resolve = done; }), 100);
    cache.invalidate("a");
    const read = (user: object) => cache.read(user, "a", async () => 3, 100);
    await cache.read(owner, "a", async () => 2, 100);
    resolve(1);
    await old;
    expect(await read(owner)).toBe(2);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 101);
    expect(await read(owner)).toBe(3);
    expect(await cache.read({}, "a", async () => 4, 100)).toBe(4);
  });
});
