import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  estimate1RM,
  warmupPercents,
  weekPercents,
  roundToPlate,
} from "../lib/tm";
import { loadProfile as loadProfileLocal } from "../lib/storage";
import {
  loadProfileRemote,
  saveProfile,
  saveSession,
  updateSession,
  bestEst1RM,
  recentSessions,
  defaultEquipment,
  normalizeEquipment,
  getStoredTeamSelection,
  type Team,
  type Profile,
  type SessionRecord,
} from "../lib/db";
import CoachTips from "../components/CoachTips";
import TrendMini from "../components/TrendMini";
import { useActiveAthlete } from "../context/ActiveAthleteContext";
import { PlateCalculatorDisplay, computePlatePlan, flattenPlatesForVisual } from "../components/PlateMath";
import "./session.css";
import { useDevice } from "../lib/device";
import { useAuth } from "../lib/auth";
import { useToast } from "../context/ToastContext";
import SessionAiHelper, {
  AmrapVoiceTrigger,
  SessionHelpTrigger,
  type SessionAiTab,
} from "../components/SessionAiHelper";

type Lift = "bench" | "squat" | "deadlift";
type Week = 1 | 2 | 3;
type Unit = "lb" | "kg";

type SetOutcome = { status: "" | "S" | "F"; actualReps: string };

const warmRepLabels = ["5", "5", "3"];
const workRepLabels: Record<Week, [string, string, string]> = {
  1: ["5", "5", "5+"],
  2: ["3", "3", "3+"],
  3: ["5", "3", "1+"],
};

const LIFT_LABELS: Record<Lift, string> = {
  bench: "Bench Press",
  squat: "Back Squat",
  deadlift: "Deadlift",
};

const trainingMaxIncrement = (lift: Lift, unit: Unit): number => {
  const isLower = lift === "squat" || lift === "deadlift";
  return unit === "kg" ? (isLower ? 5 : 2.5) : (isLower ? 10 : 5);
};

const bumpTrainingMax = (
  tm: Profile["tm"] | undefined,
  lift: Lift,
  unit: Unit
): Profile["tm"] | undefined => {
  if (!tm) return tm;
  const current = tm[lift];
  if (typeof current !== "number" || !Number.isFinite(current)) return tm;
  const increment = trainingMaxIncrement(lift, unit);
  return { ...tm, [lift]: Number((current + increment).toFixed(2)) };
};

const adjustTrainingMaxByCycles = (
  tm: Profile["tm"] | undefined,
  lift: Lift,
  unit: Unit,
  deltaCycles: number
): Profile["tm"] | undefined => {
  if (!tm || !Number.isFinite(deltaCycles) || deltaCycles === 0) return tm;
  const current = tm[lift];
  if (typeof current !== "number" || !Number.isFinite(current)) return tm;
  const increment = trainingMaxIncrement(lift, unit);
  const next = current + increment * deltaCycles;
  return { ...tm, [lift]: Number(Math.max(0, next).toFixed(2)) };
};

const WEEK_THEMES: Record<Week, { name: string; focus: string; blurb: string }> = {
  1: {
    name: "Foundation Volume",
    focus: "Set The Tone With Crisp Sets Of Five.",
    blurb: "Smooth Technique And Steady Breathing Build Momentum For The Cycle.",
  },
  2: {
    name: "Power Triples",
    focus: "Drive Explosively Through The Sticking Point.",
    blurb: "Sharpen Power Output And Keep One Rep In The Tank On Every Set.",
  },
  3: {
    name: "Peak Week",
    focus: "Prime The Nervous System And Chase A Confident AMRAP.",
    blurb: "Own Each Top Set And Push Smartly Into PR Territory.",
  },
};

const clampCycle = (value: number): number => {
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(3, Math.floor(value));
};

const nextCycleAfter = (value: number): number => {
  const normalized = clampCycle(value);
  return normalized >= 3 ? 1 : normalized + 1;
};

const toLocalDayKey = (value: number): string => {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const isSameLocalDay = (value: number, reference = Date.now()): boolean =>
  toLocalDayKey(value) === toLocalDayKey(reference);

const hasLiftWeekMap = (profile: Profile | null): boolean =>
  Boolean(profile?.liftWeeks && Object.keys(profile.liftWeeks).length > 0);

const hasLiftCycleMap = (profile: Profile | null): boolean =>
  Boolean(profile?.liftCycles && Object.keys(profile.liftCycles).length > 0);

const resolveLiftWeek = (profile: Profile | null, lift: Lift): Week => {
  const direct = profile?.liftWeeks?.[lift];
  if (direct === 1 || direct === 2 || direct === 3) return direct;
  if (!hasLiftWeekMap(profile)) {
    const fallback = profile?.currentWeek;
    if (fallback === 1 || fallback === 2 || fallback === 3) return fallback;
  }
  return 1;
};

const resolveLiftCycle = (profile: Profile | null, lift: Lift): number => {
  const direct = profile?.liftCycles?.[lift];
  if (typeof direct === "number" && Number.isFinite(direct)) {
    return clampCycle(direct);
  }
  if (!hasLiftCycleMap(profile)) {
    return clampCycle(profile?.currentCycle ?? 1);
  }
  return 1;
};

export default function SessionV2() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const showToast = useToast();
  const [lift, setLift] = useState<Lift>(() => {
    const state = location.state as { lift?: Lift } | null;
    return state?.lift || "bench";
  });
  const [week, setWeek] = useState<Week>(1);
  const [cycle, setCycle] = useState<number>(1);
  const [unit, setUnit] = useState<Unit>("lb");
  const [tm, setTm] = useState<number | null>(null);
  const [sessionMode, setSessionMode] = useState<"simple" | "full">("simple");
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false);
  const [currentSetIndex, setCurrentSetIndex] = useState(0);
  const [restTimer, setRestTimer] = useState(0);
  const [timerActive, setTimerActive] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [liftConfirmed, setLiftConfirmed] = useState(false);
  const [showWeekAdvancePrompt, setShowWeekAdvancePrompt] = useState(false);
  const [showPrPopup, setShowPrPopup] = useState(false);
  const [allEstMaxes, setAllEstMaxes] = useState<Record<Lift, number>>({ squat: 0, bench: 0, deadlift: 0 });
  const [allPrFlags, setAllPrFlags] = useState<Record<Lift, boolean>>({ squat: false, bench: false, deadlift: false });
  const [pendingPostSave, setPendingPostSave] = useState<(() => void) | null>(null);
  const [plateCalcTarget, setPlateCalcTarget] = useState<number | null>(null);
  const [teamSelection, setTeamSelection] = useState<Team | "">(() => getStoredTeamSelection());
  const autoAdvanceRef = useRef(false);
  const savingRef = useRef(false);

  const [step, setStep] = useState(5);
  const [amrapReps, setAmrapReps] = useState<number>(0);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  const [est, setEst] = useState<number | null>(null);
  const [prFlag, setPrFlag] = useState<boolean>(false);
  const [warmOutcomes, setWarmOutcomes] = useState<SetOutcome[]>([]);
  const [workOutcomes, setWorkOutcomes] = useState<SetOutcome[]>([]);
  const [existingTodaySession, setExistingTodaySession] = useState<SessionRecord | null>(null);
  const [aiSheetTab, setAiSheetTab] = useState<SessionAiTab | null>(null);
  const { activeAthlete, isCoach, loading: coachLoading, notifyProfileChange, version } = useActiveAthlete();
  const device = useDevice();
  const isMobileDevice = device.isMobile || (device.isTouch && !device.isDesktop);
  const targetUid = isCoach && activeAthlete ? activeAthlete.uid : undefined;
  const activeAthleteName = activeAthlete
    ? [activeAthlete.firstName, activeAthlete.lastName].filter(Boolean).join(" ") || activeAthlete.uid
    : "";

  const sessionTeam = (teamSelection || profile?.team || activeAthlete?.team) as Team | undefined;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const readTeam = () => setTeamSelection(getStoredTeamSelection());
    readTeam();
    const handleStorage = (event: StorageEvent) => {
      if (event.key === "pl-strength-team") {
        readTeam();
      }
    };
    const handleCustom = () => readTeam();
    window.addEventListener("storage", handleStorage);
    window.addEventListener("pl-team-change", handleCustom);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("pl-team-change", handleCustom);
    };
  }, []);

  useEffect(() => {
    setShowWeekAdvancePrompt(false);
    setLiftConfirmed(false);
  }, [sessionTeam]);


  useEffect(() => {
    (async () => {
      if (!user) {
        const local = loadProfileLocal();
        if (local) {
          setProfile(local);
          const nextUnit = (local.unit || "lb") as Unit;
          setUnit(nextUnit);
          setStep(nextUnit === "lb" ? 5 : 2.5);
          const tmForLift = local.tm?.[lift] ?? null;
          setTm(tmForLift ?? null);
          if (local.sessionMode) {
            setSessionMode(local.sessionMode);
          }
        } else {
          setProfile(null);
          setTm(null);
        }
        return;
      }
      if (targetUid) {
        const p = await loadProfileRemote(targetUid);
        if (p) {
          setProfile(p);
          const nextUnit = (p.unit || "lb") as Unit;
          setUnit(nextUnit);
          setStep(nextUnit === "lb" ? 5 : 2.5);
          const tmForLift = p.tm?.[lift] ?? null;
          setTm(tmForLift ?? null);
          const nextWeek = resolveLiftWeek(p, lift);
          const nextCycle = resolveLiftCycle(p, lift);
          const hasExplicitLiftData =
            typeof p.liftWeeks?.[lift] === "number" ||
            typeof p.liftCycles?.[lift] === "number";
          if (!liftConfirmed || hasExplicitLiftData) {
            setWeek(nextWeek);
            setCycle(nextCycle);
          }
          if (p.sessionMode) {
            setSessionMode(p.sessionMode);
          }
        } else {
          setProfile(null);
          setUnit("lb");
          setStep(5);
          setTm(null);
        }
      } else {
        const remote = await loadProfileRemote();
        const local = loadProfileLocal();
        const p = remote || local;
        if (p) {
          setProfile(p);
          const nextUnit = (p.unit || "lb") as Unit;
          setUnit(nextUnit);
          setStep(nextUnit === "lb" ? 5 : 2.5);
          const tmForLift = p.tm?.[lift] ?? null;
          setTm(tmForLift ?? null);
          const nextWeek = resolveLiftWeek(p, lift);
          const nextCycle = resolveLiftCycle(p, lift);
          const hasExplicitLiftData =
            typeof p.liftWeeks?.[lift] === "number" ||
            typeof p.liftCycles?.[lift] === "number";
          if (!liftConfirmed || hasExplicitLiftData) {
            setWeek(nextWeek);
            setCycle(nextCycle);
          }
          if (p.sessionMode) {
            setSessionMode(p.sessionMode);
          }
        } else {
          setProfile(null);
          setTm(null);
        }
      }
      setAmrapReps(0);
      setNote("");
      setPrFlag(false);
    })();
  }, [lift, targetUid, version, teamSelection, user]);

  const warm = useMemo(() => {
    if (!tm) return [];
    return warmupPercents().map((pct, index) => ({
      pct,
      weight: roundToPlate(tm * pct, unit, step),
      reps: Number(warmRepLabels[index]),
      repsDisplay: warmRepLabels[index],
    }));
  }, [tm, unit, step]);

  const work = useMemo(() => {
    if (!tm) return [];
    const percents = weekPercents(week);
    const repsDisplay = workRepLabels[week];
    const numericReps = week === 1 ? [5, 5, 5] : week === 2 ? [3, 3, 3] : [5, 3, 1];
    return percents.map((pct, index) => ({
      pct,
      weight: roundToPlate(tm * pct, unit, step),
      reps: numericReps[index],
      repsDisplay: repsDisplay[index],
    }));
  }, [tm, unit, step, week]);

  useEffect(() => {
    setWarmOutcomes(warm.map(() => ({ status: "", actualReps: "" })));
  }, [warm]);

  useEffect(() => {
    setWorkOutcomes(work.map(() => ({ status: "", actualReps: "" })));
  }, [work]);

  const lastWorkWeight = work[2]?.weight || 0;

  useEffect(() => {
    if (!tm || work.length === 0 || amrapReps <= 0) {
      setEst(null);
      return;
    }
    const estimate = estimate1RM(lastWorkWeight, amrapReps);
    setEst(roundToPlate(estimate, unit, step));
  }, [amrapReps, work, tm, lastWorkWeight, unit, step]);

  useEffect(() => {
    if (coachLoading) return;
    if (!user) {
      setHistory([]);
      return;
    }
    if (isCoach && !targetUid) {
      setHistory([]);
      return;
    }
    (async () => {
      const rows = await recentSessions(lift, 12, targetUid, sessionTeam);
      const chartHistory = [...rows].reverse();
      setHistory(chartHistory);

      const hasLiftProgress =
        typeof profile?.liftWeeks?.[lift] === "number" ||
        typeof profile?.liftCycles?.[lift] === "number";
      if (!liftConfirmed && rows.length > 0 && !hasLiftProgress) {
        const lastSession = rows[0];
        const lastWeek = lastSession.week;
        const lastCycle = lastSession.cycle ?? 1;
        const nextWeek: Week = lastWeek === 1 ? 2 : lastWeek === 2 ? 3 : 1;
        const nextCycle = lastWeek === 3 ? nextCycleAfter(lastCycle) : lastCycle;
        setWeek(nextWeek);
        setCycle(clampCycle(nextCycle));
      }
    })();
  }, [lift, targetUid, isCoach, coachLoading, version, liftConfirmed, sessionTeam, profile, user]);

  const setWarmStatus = (index: number, status: "" | "S" | "F") => {
    setWarmOutcomes((prev) => {
      const next = [...prev];
      const current = next[index] ?? { status: "", actualReps: "" };
      next[index] = {
        status,
        actualReps: status === "F" ? current.actualReps : "",
      };
      return next;
    });
  };

  const setWarmActual = (index: number, value: string) => {
    setWarmOutcomes((prev) => {
      const next = [...prev];
      next[index] = { status: "F", actualReps: value };
      return next;
    });
  };

  const setWorkStatus = (index: number, status: "" | "S" | "F") => {
    setWorkOutcomes((prev) => {
      const next = [...prev];
      const current = next[index] ?? { status: "", actualReps: "" };
      next[index] = {
        status,
        actualReps: status === "F" ? current.actualReps : "",
      };
      return next;
    });
  };

  const setWorkActual = (index: number, value: string) => {
    setWorkOutcomes((prev) => {
      const next = [...prev];
      next[index] = { status: "F", actualReps: value };
      return next;
    });
  };

  const statusValue = (outcome?: SetOutcome): "S" | "F" | undefined =>
    outcome?.status === "S" || outcome?.status === "F" ? outcome.status : undefined;

  const actualValue = (outcome?: SetOutcome): number | undefined => {
    if (!outcome || outcome.status !== "F") return undefined;
    const parsed = Number(outcome.actualReps);
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    return parsed;
  };

  const mergeSets = (
    sets: Array<{ pct: number; weight: number; reps: number }>,
    outcomes: SetOutcome[]
  ) =>
    sets.map((set, index) => {
      const status = statusValue(outcomes[index]);
      const actual = actualValue(outcomes[index]);
      return {
        ...set,
        ...(status ? { status } : {}),
        ...(typeof actual === "number" ? { actualReps: actual } : {}),
      };
    });

  async function save(options?: { allowUpdate?: boolean }) {
    if (savingRef.current) return;
    savingRef.current = true;

    if (!tm || work.length === 0 || amrapReps <= 0) {
      savingRef.current = false;
      showToast("Set a training max and enter AMRAP reps.", "warning");
      return;
    }
    const missingActual = [...warmOutcomes, ...workOutcomes.slice(0, workOutcomes.length - 1)].some(
      (outcome) => outcome?.status === "F" && !outcome.actualReps.trim()
    );
    if (missingActual) {
      savingRef.current = false;
      showToast("Enter the actual reps completed for any set marked as a fail.", "warning");
      return;
    }

    const warmWithResults = mergeSets(warm, warmOutcomes);
    const workWithResults = mergeSets(work, workOutcomes);

    if (options?.allowUpdate) {
      setExistingTodaySession(null);
    }

    setSaving(true);
    try {
      const recent = await recentSessions(lift, 25, targetUid, sessionTeam);
      const existingForToday = recent.find((row) => {
        if (row.source !== "remote" || !row.id) return false;
        const createdAt = typeof row.createdAt === "number" ? row.createdAt : 0;
        return createdAt > 0 && isSameLocalDay(createdAt);
      });

      if (existingForToday && !options?.allowUpdate) {
        setExistingTodaySession(existingForToday);
        savingRef.current = false;
        return;
      }

      const est1rm = roundToPlate(estimate1RM(lastWorkWeight, amrapReps), unit, step);
      const best = await bestEst1RM(lift, 20, targetUid, sessionTeam);
      const pr = est1rm > best;

      const payload = {
        lift,
        week,
        cycle,
        team: sessionTeam,
        unit,
        tm,
        warmups: warmWithResults,
        work: workWithResults,
        amrap: { weight: lastWorkWeight, reps: amrapReps },
        est1rm,
        note,
        pr,
      };

      if (existingForToday?.id) {
        const ownerUid = targetUid ?? user?.uid;
        if (!ownerUid) {
          throw new Error("Unable to resolve athlete UID for session update.");
        }
        await updateSession(ownerUid, existingForToday.id, payload);
      } else {
        await saveSession(payload, targetUid, { requireRemote: !!targetUid });
      }

      setExistingTodaySession(null);

      setPrFlag(pr);
      setEst(est1rm);

      const allLifts: Lift[] = ["squat", "bench", "deadlift"];
      const otherLifts = allLifts.filter((l) => l !== lift);
      const [other1, other2] = await Promise.all(
        otherLifts.map((l) => bestEst1RM(l, 20, targetUid, sessionTeam))
      );
      const maxes: Record<Lift, number> = { squat: 0, bench: 0, deadlift: 0 };
      maxes[lift] = est1rm;
      maxes[otherLifts[0]] = other1;
      maxes[otherLifts[1]] = other2;
      const prFlags: Record<Lift, boolean> = { squat: false, bench: false, deadlift: false };
      prFlags[lift] = pr;
      setAllEstMaxes(maxes);
      setAllPrFlags(prFlags);

      if (week === 3) {
        setPendingPostSave(() => async () => {
          autoAdvanceRef.current = true;
          const nextCyc = nextCycleAfter(cycle);
          const resetCycle = clampCycle(cycle) === 3;
          await advanceWeek();
          showToast(
            resetCycle
              ? `Week 3 complete. ${LIFT_LABELS[lift]} reset to Cycle 1. Re-test your 1RM and start Week 1.`
              : `Week 3 complete. ${LIFT_LABELS[lift]} moved to Cycle ${nextCyc}. Training max updated.`,
            "success"
          );
          navigate("/");
        });
      } else {
        const rows = await recentSessions(lift, 12, targetUid, sessionTeam);
        setHistory(rows.reverse());
        notifyProfileChange();

        if (sessionMode === "simple") {
          setPendingPostSave(() => () => navigate("/"));
        } else {
          setPendingPostSave(() => () => setShowWeekAdvancePrompt(true));
        }
      }
      setShowPrPopup(true);
    } catch (err) {
      console.warn("Failed to save session", err);
      showToast("Unable to save session right now. Please try again.", "error");
      savingRef.current = false;
    } finally {
      savingRef.current = false;
      setSaving(false);
      autoAdvanceRef.current = false;
    }
  }

  const persistLiftProgress = async (
    nextWeek: Week,
    nextCycle: number,
    nextTm?: Profile["tm"]
  ) => {
    const clampedCycle = clampCycle(nextCycle);
    setWeek(nextWeek);
    setCycle(clampedCycle);
    setLiftConfirmed(true);
    if (!profile) return;
    const nextLiftWeeks = { ...(profile.liftWeeks ?? {}) };
    nextLiftWeeks[lift] = nextWeek;
    const nextLiftCycles = { ...(profile.liftCycles ?? {}) };
    nextLiftCycles[lift] = clampedCycle;
    const updatedProfile: Profile = {
      ...profile,
      liftWeeks: nextLiftWeeks,
      liftCycles: nextLiftCycles,
      currentWeek: nextWeek,
      currentCycle: clampedCycle,
      tm: nextTm ?? profile.tm,
    };
    await saveProfile(updatedProfile, { skipLocal: Boolean(targetUid), requireRemote: true });
    setProfile(updatedProfile);
    const nextTmValue = updatedProfile.tm?.[lift];
    setTm(typeof nextTmValue === "number" && Number.isFinite(nextTmValue) ? nextTmValue : null);
    notifyProfileChange();
  };

  const toggleSessionMode = async () => {
    const newMode = sessionMode === "simple" ? "full" : "simple";
    setSessionMode(newMode);
    if (profile) {
      const updated = { ...profile, sessionMode: newMode } as Profile;
      setProfile(updated);
      try {
        await saveProfile(updated, { skipLocal: Boolean(targetUid), requireRemote: true });
      } catch {
        showToast("View changed for this session. Could not save your preference.", "error");
      }
    }
  };

  const handleWeekChange = async (newWeek: Week) => {
    await persistLiftProgress(newWeek, cycle);
  };

  const handleCycleChange = async (newCycle: number) => {
    const normalized = clampCycle(newCycle);
    const baseCycle = profile ? resolveLiftCycle(profile, lift) : clampCycle(cycle);
    const delta = normalized - baseCycle;
    const nextTm =
      delta === 0 ? profile?.tm : adjustTrainingMaxByCycles(profile?.tm, lift, unit, delta);
    await persistLiftProgress(week, normalized, nextTm);
  };

  const advanceWeek = async () => {
    const alreadyLocked = autoAdvanceRef.current;
    if (!alreadyLocked) autoAdvanceRef.current = true;
    const effectiveWeek: Week = week;
    try {
      if (effectiveWeek === 3) {
        const currentCycle = clampCycle(cycle);
        const nextCycle = nextCycleAfter(currentCycle);
        const nextTm =
          currentCycle === 3 ? profile?.tm : bumpTrainingMax(profile?.tm, lift, unit);
        await persistLiftProgress(1, nextCycle, nextTm);
      } else {
        const nextWeek: Week = effectiveWeek === 1 ? 2 : 3;
        await persistLiftProgress(nextWeek, cycle);
      }
      setShowWeekAdvancePrompt(false);
    } finally {
      if (!alreadyLocked) autoAdvanceRef.current = false;
    }
  };

  const maybeAutoAdvanceWeek3 = async () => {
    if (autoAdvanceRef.current) return false;
    if (!profile) return false;
    const effectiveWeek = resolveLiftWeek(profile, lift);
    const effectiveCycle = resolveLiftCycle(profile, lift);
    if (effectiveWeek !== 3) return false;
    const latest = history[history.length - 1];
    if (!latest || latest.week !== 3) return false;
    if (clampCycle(latest.cycle ?? 1) !== effectiveCycle) return false;
    setShowWeekAdvancePrompt(false);
    await advanceWeek();
    return true;
  };

  useEffect(() => {
    void maybeAutoAdvanceWeek3();
  }, [history, profile, lift, cycle, week]);

  const estSeries = history
    .map((row) =>
      typeof row.est1rm === "number"
        ? roundToPlate(
            row.est1rm,
            row.unit,
            row.unit === "lb" ? 5 : 2.5
          )
        : undefined
    )
    .filter((value): value is number => typeof value === "number" && !Number.isNaN(value));
  const prevBest = estSeries.length ? Math.max(...estSeries) : 0;

  const [timerPaused, setTimerPaused] = useState(false);
  const [timerDuration, setTimerDuration] = useState(150);
  const [failedReps, setFailedReps] = useState<number | null>(null);
  const endTime = useRef(0);

  // A different workout starts at the first set. Changing the view leaves the set and timer intact.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset only when the workout identity changes.
  useEffect(() => {
    setCurrentSetIndex(0);
    setTimerActive(false);
    setFailedReps(null);
  }, [lift, week, cycle, targetUid, sessionTeam]);

  useEffect(() => {
    if (!timerActive || timerPaused) return;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((endTime.current - Date.now()) / 1000));
      setRestTimer(left);
      if (left === 0) {
        setTimerActive(false);
        navigator.vibrate?.([200, 100, 200]);
      }
    }, 250);
    return () => clearInterval(timer);
  }, [timerActive, timerPaused]);

  const startRestTimer = (seconds: number) => {
    endTime.current = Date.now() + seconds * 1000;
    setTimerDuration(seconds);
    setRestTimer(seconds);
    setTimerPaused(false);
    setTimerActive(true);
  };
  const formatTime = (n: number) => Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");

  const modeSwitch = (
    <div className="inline-flex rounded-v2-sm border border-v2-surface-700 p-0.5 text-sm font-semibold" role="group" aria-label="Session view">
      {(["simple", "full"] as const).map(mode => (
        <button type="button" key={mode} aria-pressed={mode === (tm ? sessionMode : "full")}
          disabled={!tm && mode === "simple"} onClick={() => { if (sessionMode !== mode) void toggleSessionMode(); }}
          className={"capitalize px-3 min-h-touch rounded-v2-sm " + (mode === (tm ? sessionMode : "full") ? "bg-v2-ink-50 text-v2-surface-950" : "text-v2-ink-300")}>
          {mode}
        </button>
      ))}
    </div>
  );

  const handleApplyParsedLog = (parsed: { lift?: Lift; amrapReps?: number; note?: string }) => {
    if (parsed.lift && parsed.lift !== lift) {
      setLift(parsed.lift);
    }
    if (typeof parsed.amrapReps === "number" && Number.isFinite(parsed.amrapReps)) {
      setAmrapReps(Math.max(0, Math.floor(parsed.amrapReps)));
    }
    if (parsed.note) {
      setNote(parsed.note);
    }
  };

  const allSets = [...warm.map((s, i) => ({ ...s, phase: 'warm' as const, index: i })),
                   ...work.map((s, i) => ({ ...s, phase: 'work' as const, index: i }))];

  const theme = WEEK_THEMES[week];
  const liftLabel = LIFT_LABELS[lift];
  const cycleNumber = cycle;
  const quickStats = [
    {
      label: "Training Max",
      value: tm && Number.isFinite(tm) ? `${tm} ${unit}` : "Set in Calculator",
    },
    {
      label: "Best Est. 1RM",
      value: prevBest > 0 ? `${prevBest} ${unit}` : "Log a session",
    },
  ];
  const heroBadge = targetUid
    ? `Working with ${activeAthleteName}`
    : "Personal session";

  const existingSessionModal = existingTodaySession ? (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-md rounded-v2-xl bg-v2-surface-900 border border-v2-surface-800 p-6 shadow-v2-elev-2 space-y-4">
        <div className="space-y-1">
          <h3 className="font-v2-heading uppercase tracking-[0.18em] text-xl font-bold text-v2-ink-50">Lift Already Recorded Today</h3>
          <p className="text-sm text-v2-ink-300">
            A {LIFT_LABELS[lift]} session is already saved with{" "}
            <span className="font-v2-mono tabular-nums font-semibold text-v2-ink-50">
              {existingTodaySession.amrap?.weight ?? 0} {existingTodaySession.unit} x{" "}
              {existingTodaySession.amrap?.reps ?? 0}
            </span>
            .
          </p>
          <p className="text-sm text-v2-ink-300">Do you want to update that entry?</p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => setExistingTodaySession(null)}
            className={`min-h-touch px-4 py-2 rounded-v2-md border border-v2-surface-800 text-v2-ink-300 font-semibold hover:bg-v2-surface-800 duration-v2-quick`}
          >
            Keep Existing
          </button>
          <button
            type="button"
            onClick={() => void save({ allowUpdate: true })}
            className={`min-h-touch px-4 py-2 rounded-v2-md bg-v2-accent-700 text-v2-ink-50 font-semibold hover:bg-v2-accent-800 duration-v2-quick`}
          >
            Update Entry
          </button>
        </div>
      </div>
    </div>
  ) : null;

  const aiHelperModal = (
    <SessionAiHelper
      isOpen={aiSheetTab !== null}
      initialTab={aiSheetTab ?? "log"}
      onClose={() => setAiSheetTab(null)}
      lift={lift}
      week={week}
      unit={unit}
      tm={tm}
      plannedAmrapWeight={lastWorkWeight || null}
      onApplyParsedLog={handleApplyParsedLog}
    />
  );

  if (coachLoading) {
    return (
      <div className="bg-v2-surface-950 min-h-screen flex items-center justify-center">
        <div className="font-v2-heading uppercase tracking-[0.2em] text-v2-ink-500 animate-pulse text-sm">Loading coach tools...</div>
      </div>
    );
  }

  if (sessionMode === "simple" && tm) {
    const currentSet = allSets[currentSetIndex];
    const isLastSet = currentSetIndex === allSets.length - 1;
    const isAMRAPSet = currentSet?.phase === 'work' && currentSetIndex === allSets.length - 1;
    const equipment = normalizeEquipment(profile?.equipment);
    const bars = equipment.bars[unit];
    const bar = bars.find(b => b.id === equipment.activeBarId[unit]) ?? bars[0];
    const plan = computePlatePlan(currentSet.weight, bar?.weight ?? 0, equipment.plates[unit]);
    const plates = plan && plan.perSide.reduce((n,p) => n+p.count,0) <= 8 ? flattenPlatesForVisual(plan.perSide) : [];
    const next = allSets[currentSetIndex+1];
    const complete = (missed?: number) => {
      const { phase, index } = currentSet;
      if (missed === undefined) {
        if (phase === "warm") setWarmStatus(index,"S");
        else setWorkStatus(index,"S");
        if (phase === "work" && next) startRestTimer(150);
      } else {
        if (phase === "warm") setWarmActual(index,String(missed));
        else setWorkActual(index,String(missed));
      }
      setFailedReps(null);
      if (next) setCurrentSetIndex(currentSetIndex + 1);
    };
    const counter = (value:number, change:(n:number)=>void, max=999) => (
      <div className="ws-actions ws-counter">
        <button aria-label="Remove a rep" disabled={!value} onClick={() => change(value-1)}>−</button>
        <output>{value}</output>
        <button aria-label="Add a rep" disabled={value>=max} onClick={() => change(value+1)}>+</button>
      </div>
    );


    return (
      <>
        {existingSessionModal}
        {aiHelperModal}
        {plateCalcTarget !== null && (
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
            onClick={() => setPlateCalcTarget(null)}
          >
            <div
              className="w-full max-w-2xl rounded-v2-xl bg-v2-surface-900 p-1 shadow-v2-elev-2"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="rounded-v2-lg bg-v2-surface-900 p-6 space-y-4 border border-v2-surface-800">
                <div className="flex justify-between items-center">
                  <h3 className="font-v2-heading uppercase tracking-[0.18em] text-xl font-bold text-v2-ink-50">Plate Math</h3>
                  <button
                    onClick={() => setPlateCalcTarget(null)}
                    className="text-v2-ink-500 hover:text-v2-ink-50 px-3 py-1 rounded-v2-sm hover:bg-v2-surface-800 duration-v2-quick"
                  >
                    Close
                  </button>
                </div>
                <PlateCalculatorDisplay
                  targetWeight={plateCalcTarget}
                  unit={unit}
                  equipment={profile?.equipment ?? defaultEquipment()}
                />
              </div>
            </div>
          </div>
        )}

        <div className="ws">
          <div className="ws-pad">
            <div className="ws-line">
              <span className="ws-label">Cycle {cycle} · Week {week} · {theme.name}</span>
              <SessionHelpTrigger onClick={() => setAiSheetTab("qa")} />
            </div>
            <div className="ws-line"><h1>{liftLabel}</h1>{modeSwitch}</div>
            {isCoach && <p>{heroBadge}</p>}
            <div className="ws-steps">
              {allSets.map((set,i) => (
                <button key={i} aria-label={"Set " + (i+1)} aria-current={i===currentSetIndex ? "step" : undefined}
                  disabled={timerActive} data-status={(set.phase==="warm" ? warmOutcomes : workOutcomes)[set.index]?.status}
                  onClick={() => setCurrentSetIndex(i)} />
              ))}
            </div>
          </div>
          {timerActive ? (
            <div className="ws-hero ws-clock">
              <span className="ws-label">{timerPaused ? "Paused" : "Rest"} · Before set {currentSetIndex+1}</span>
              <div className="ws-weight" role="timer"><b>{formatTime(restTimer)}</b></div>
              <progress value={restTimer} max={timerDuration} aria-label="Rest remaining" />
              <div className="ws-actions">
                <button onClick={() => {
                  if (timerPaused) endTime.current = Date.now() + restTimer * 1000;
                  setTimerPaused(!timerPaused);
                }}>{timerPaused ? "Resume" : "Pause"}</button>
                <button onClick={() => {
                  endTime.current += 30000;
                  setRestTimer(t => t+30);
                  setTimerDuration(t => t+30);
                }}>+30 sec</button>
              </div>
            </div>
          ) : (
            <div className={"ws-hero "+currentSet.phase} aria-live="polite">
              <div className="ws-line ws-label">
                <span>{isAMRAPSet ? "Final set · AMRAP" : currentSet.phase==="warm" ? "Warm-up" : "Work set"}</span>
                <span>Set {currentSetIndex+1} / {allSets.length}</span>
              </div>
              <div className={"ws-weight " + (String(currentSet.weight).length>3 ? "long" : "")}>
                <b>{currentSet.weight}</b> {unit} <span>×</span> <b>{currentSet.repsDisplay}</b> reps
              </div>
              <strong>{Math.round(currentSet.pct*100)}% of {tm} {unit} training max</strong>
            </div>
          )}
          <div className="ws-pad grow">
            {isAMRAPSet && !timerActive ? <>
              <div className="ws-line">
                <h2>Reps completed</h2>
                <AmrapVoiceTrigger onClick={() => setAiSheetTab("log")} />
              </div>
              {counter(amrapReps,setAmrapReps)}
              <div className="ws-line"><strong>Estimated max</strong><b>{est ? est+" "+unit : "Enter reps"}</b></div>
              <label>Set note<input value={note} onChange={e => setNote(e.target.value)} placeholder="Form cues, RPE, reminders" /></label>
              <button className="ws-link" onClick={() => setPlateCalcTarget(lastWorkWeight)}>Plate calculator ›</button>
            </> : <>
              <div className="ws-line">
                <h2>{timerActive ? "Up next" : "Load the bar"}</h2>
                <button onClick={() => setPlateCalcTarget(currentSet.weight)} className="ws-link">Plates ›</button>
              </div>
              {timerActive && <h2>{currentSet.weight} {unit} × {currentSet.repsDisplay}</h2>}
              {plan && bar && <>
                {currentSet.weight >= bar.weight && (plates.length>0 || !plan.perSide.length) && (
                  <div className="ws-bar" aria-hidden="true">
                    {["left","right"].map(side => <div key={side}>
                      {plates.map((p,i) => <span key={i} style={{
                        height: (35+65*Math.min(1,p/(unit==="lb" ? 45 : 20)))+"%",
                        background: p>=(unit==="lb" ? 25 : 10) ? "#932135" : "#475569",
                      }}>{plates.length<=5 ? p : ""}</span>)}
                    </div>)}
                  </div>
                )}
                <p className="ws-summary">{currentSet.weight<bar.weight ? "Target is lighter than the selected bar."
                  : plan.perSide.length ? plan.perSide.map(p => (p.count>1 ? p.count+" × " : "")+p.weight).join(" + ")+" "+unit+" per side"
                  : "Bar only"}</p>
                {!plan.isPossible && <p role="status">Current equipment totals {plan.totalUsed} {unit}.</p>}
              </>}
              {!timerActive && <>
                <div className="ws-line"><h2>Rest timer</h2>{currentSet.phase==="work" && <span>Auto · 2:30</span>}</div>
                <div className="ws-actions">{[60,120,180].map(n => <button key={n} onClick={() => startRestTimer(n)}>{formatTime(n)}</button>)}</div>
                {next && <div className="ws-line"><strong>Up next</strong><span>{next.weight} {unit} × {next.repsDisplay}</span></div>}
              </>}
            </>}
          </div>
          <div className="ws-pad ws-bottom">
            <div className="ws-actions">
              {timerActive ? <button className="ws-primary" onClick={() => setTimerActive(false)}>End rest</button>
                : isAMRAPSet ? <button className="ws-primary" disabled={saving || amrapReps<=0} onClick={() => void save()}>{saving ? "Saving…" : "Save Session"}</button>
                : <>
                  <button className="ws-done" onClick={() => complete()}>✓ Done</button>
                  <button className="ws-failed" onClick={() => setFailedReps(0)}>Failed</button>
                </>}
            </div>
            {!timerActive && <div className="ws-line">
              <button className="ws-link" disabled={currentSetIndex===0} onClick={() => setCurrentSetIndex(currentSetIndex-1)}>← Prev</button>
              {!isAMRAPSet && <AmrapVoiceTrigger compact onClick={() => setAiSheetTab("log")} />}
              <button className="ws-link" disabled={isLastSet} onClick={() => setCurrentSetIndex(currentSetIndex+1)}>Next →</button>
            </div>}
          </div>
          {failedReps!==null && <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/70 p-4" role="dialog" aria-modal="true" aria-label="Reps completed">
            <div className="ws-pad w-full max-w-sm bg-v2-surface-900">
              <div className="ws-line"><h2>Reps completed</h2><button className="ws-link" onClick={() => setFailedReps(null)}>Cancel</button></div>
              {counter(failedReps,setFailedReps,currentSet.reps-1)}
              <div className="ws-actions"><button className="ws-primary" onClick={() => complete(failedReps)}>Log {failedReps} {failedReps===1?"rep":"reps"}</button></div>
            </div>
          </div>}
        </div>

        {showPrPopup && (
          <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
            <div className="w-full max-w-sm rounded-v2-xl bg-v2-surface-900 p-6 shadow-v2-elev-2 space-y-5 animate-in fade-in zoom-in duration-200 border border-v2-surface-800">
              <div className="text-center space-y-1">
                {Object.values(allPrFlags).some(Boolean) ? (
                  <h3 className="font-v2-heading text-2xl font-bold uppercase tracking-[0.2em] text-v2-warn-300">
                    New Personal Record
                  </h3>
                ) : (
                  <h3 className="font-v2-heading text-xl font-bold uppercase tracking-[0.18em] text-v2-ink-50">Session Complete</h3>
                )}
                <p className="text-sm text-v2-ink-500">Estimated Max Overview</p>
              </div>
              <div className="space-y-3">
                {(["squat", "bench", "deadlift"] as Lift[]).map((l) => {
                  const isPr = allPrFlags[l];
                  const value = allEstMaxes[l];
                  const liftColors: Record<Lift, { bg: string; border: string; text: string; accent: string }> = {
                    squat: { bg: "bg-v2-accent-950/50", border: "border-v2-accent-800", text: "text-v2-accent-300", accent: "text-v2-accent-100" },
                    bench: { bg: "bg-v2-info-950/50", border: "border-v2-info-800", text: "text-v2-info-300", accent: "text-v2-info-100" },
                    deadlift: { bg: "bg-v2-warn-950/50", border: "border-v2-warn-800", text: "text-v2-warn-300", accent: "text-v2-warn-100" },
                  };
                  const colors = liftColors[l];
                  return (
                    <div
                      key={l}
                      className={`relative rounded-v2-md border p-4 duration-v2-quick ${
                        isPr
                          ? "border-v2-warn-500 bg-v2-warn-950/60"
                          : `${colors.bg} ${colors.border}`
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <div className={`font-v2-heading text-[11px] font-semibold uppercase tracking-[0.22em] ${isPr ? "text-v2-warn-300" : colors.text}`}>
                            {LIFT_LABELS[l]}
                          </div>
                          <div className={`font-v2-mono tabular-nums text-3xl font-bold ${isPr ? "text-v2-warn-300" : colors.accent}`}>
                            {value > 0 ? `${value} ${unit}` : "—"}
                          </div>
                        </div>
                        {isPr && (
                          <span className="inline-flex items-center rounded-full border border-v2-warn-700 bg-v2-warn-950/60 px-2 py-0.5 font-v2-heading text-[10px] font-bold uppercase tracking-[0.2em] text-v2-warn-300">
                            PR
                          </span>
                        )}
                      </div>
                      {isPr && (
                        <div className="mt-1">
                          <span className="inline-flex items-center gap-1 rounded-full bg-v2-warn-950/60 border border-v2-warn-700 px-2.5 py-0.5 font-v2-heading text-[11px] font-bold text-v2-warn-300 uppercase tracking-[0.18em]">
                            New Personal Record
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <button
                onClick={() => {
                  setShowPrPopup(false);
                  if (pendingPostSave) {
                    pendingPostSave();
                    setPendingPostSave(null);
                  }
                }}
                className="min-h-touch-lg w-full py-4 rounded-v2-md bg-v2-accent-700 hover:bg-v2-accent-800 text-v2-ink-50 font-v2-heading uppercase tracking-[0.14em] font-bold text-lg shadow-v2-elev-1 duration-v2-quick"
              >
                Back to Home
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return (
    <div className="bg-v2-surface-950 min-h-screen">
      <div className="container py-2 space-y-3 sm:py-6 sm:space-y-8">
      {existingSessionModal}
      {aiHelperModal}
      {showWeekAdvancePrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-v2-xl bg-v2-surface-900 border border-v2-surface-800 p-6 shadow-v2-elev-2 space-y-4">
            <div className="text-center space-y-2">
              <h3 className="font-v2-heading text-xl font-bold uppercase tracking-[0.18em] text-v2-ink-50">Week {week} Complete!</h3>
              <p className="text-sm text-v2-ink-300">
                You've Logged {liftLabel} For Week {week}. Nice Work!
              </p>
            </div>
            <div className="rounded-v2-md bg-v2-success-950/60 border border-v2-success-700 p-4 text-center">
              <p className="text-sm font-medium text-v2-success-300">
                Ready To Advance {liftLabel} To Week {week === 3 ? 1 : week + 1} (Cycle {week === 3 ? nextCycleAfter(cycleNumber) : cycleNumber})?
              </p>
              {week === 3 && (
                <p className="mt-1 text-xs text-v2-success-300">
                  {cycleNumber >= 3
                    ? "Cycle resets to 1. Re-test your 1RM before starting over."
                    : "Training Max will increase for this lift."}
                </p>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => setShowWeekAdvancePrompt(false)}
                className="min-h-touch px-4 py-3 rounded-v2-md border border-v2-surface-800 text-v2-ink-300 font-semibold hover:bg-v2-surface-800 duration-v2-quick"
              >
                Not Yet
              </button>
              <button
                onClick={advanceWeek}
                className="min-h-touch px-4 py-3 rounded-v2-md bg-v2-accent-700 text-v2-ink-50 font-semibold hover:bg-v2-accent-800 shadow-v2-elev-1 duration-v2-quick"
              >
                Yes, Advance →
              </button>
            </div>
          </div>
        </div>
      )}

      {showPrPopup && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm rounded-v2-xl bg-v2-surface-900 p-6 shadow-v2-elev-2 space-y-5 animate-in fade-in zoom-in duration-200 border border-v2-surface-800">
            <div className="text-center space-y-1">
              {Object.values(allPrFlags).some(Boolean) ? (
                <h3 className="font-v2-heading text-2xl font-bold uppercase tracking-[0.2em] text-v2-warn-300">
                  New Personal Record
                </h3>
              ) : (
                <h3 className="font-v2-heading text-xl font-bold uppercase tracking-[0.18em] text-v2-ink-50">Session Complete</h3>
              )}
              <p className="text-sm text-v2-ink-500">Estimated Max Overview</p>
            </div>

            <div className="space-y-3">
              {(["squat", "bench", "deadlift"] as Lift[]).map((l) => {
                const isPr = allPrFlags[l];
                const value = allEstMaxes[l];
                const liftColors: Record<Lift, { bg: string; border: string; text: string; accent: string }> = {
                  squat: { bg: "bg-v2-accent-950/50", border: "border-v2-accent-800", text: "text-v2-accent-300", accent: "text-v2-accent-100" },
                  bench: { bg: "bg-v2-info-950/50", border: "border-v2-info-800", text: "text-v2-info-300", accent: "text-v2-info-100" },
                  deadlift: { bg: "bg-v2-warn-950/50", border: "border-v2-warn-800", text: "text-v2-warn-300", accent: "text-v2-warn-100" },
                };
                const colors = liftColors[l];
                return (
                  <div
                    key={l}
                    className={`relative rounded-v2-md border p-4 duration-v2-quick ${
                      isPr
                        ? "border-v2-warn-500 bg-v2-warn-950/60"
                        : `${colors.bg} ${colors.border}`
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div>
                        <div className={`font-v2-heading text-[11px] font-semibold uppercase tracking-[0.22em] ${isPr ? "text-v2-warn-300" : colors.text}`}>
                          {LIFT_LABELS[l]}
                        </div>
                        <div className={`font-v2-mono tabular-nums text-3xl font-bold ${isPr ? "text-v2-warn-300" : colors.accent}`}>
                          {value > 0 ? `${value} ${unit}` : "—"}
                        </div>
                      </div>
                      {isPr && (
                        <span className="inline-flex items-center rounded-full border border-v2-warn-700 bg-v2-warn-950/60 px-2 py-0.5 font-v2-heading text-[10px] font-bold uppercase tracking-[0.2em] text-v2-warn-300">
                          PR
                        </span>
                      )}
                    </div>
                    {isPr && (
                      <div className="mt-1">
                        <span className="inline-flex items-center gap-1 rounded-full bg-v2-warn-950/60 border border-v2-warn-700 px-2.5 py-0.5 font-v2-heading text-[11px] font-bold text-v2-warn-300 uppercase tracking-[0.18em]">
                          New Personal Record
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <button
              onClick={() => {
                setShowPrPopup(false);
                if (pendingPostSave) {
                  pendingPostSave();
                  setPendingPostSave(null);
                }
              }}
              className="min-h-touch-lg w-full py-4 rounded-v2-md bg-v2-accent-700 hover:bg-v2-accent-800 text-v2-ink-50 font-v2-heading uppercase tracking-[0.14em] font-bold text-lg shadow-v2-elev-1 duration-v2-quick"
            >
              Back to Home
            </button>
          </div>
        </div>
      )}

      {plateCalcTarget !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
          onClick={() => setPlateCalcTarget(null)}
        >
          <div
            className="w-full max-w-2xl rounded-v2-xl bg-v2-surface-900 p-1 shadow-v2-elev-2"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rounded-v2-lg bg-v2-surface-900 p-6 space-y-4 border border-v2-surface-800">
              <div className="flex justify-between items-center">
                <h3 className="font-v2-heading text-xl font-bold uppercase tracking-[0.18em] text-v2-ink-50">Plate Math</h3>
                <button
                  onClick={() => setPlateCalcTarget(null)}
                  className="text-v2-ink-500 hover:text-v2-ink-50 px-3 py-1 rounded-v2-sm hover:bg-v2-surface-800 duration-v2-quick"
                >
                  Close
                </button>
              </div>
              <PlateCalculatorDisplay
                targetWeight={plateCalcTarget}
                unit={unit}
                equipment={profile?.equipment ?? defaultEquipment()}
              />
            </div>
          </div>
        </div>
      )}

      <div className="rounded-v2-lg bg-v2-surface-900 border border-v2-surface-800 p-1 shadow-v2-elev-1">
        <div className="grid grid-cols-3 gap-1">
          {([1, 2, 3] as Week[]).map((w) => {
            const isActive = week === w;
            const recentHistory = history.slice(-3);
            const lastDone = recentHistory.filter((h: any) => h.week === w).pop();
            const isDone = Boolean(lastDone);

            const weekTheme = WEEK_THEMES[w];
            return (
              <button
                key={w}
                aria-pressed={isActive}
                onClick={() => handleWeekChange(w)}
                className={`relative rounded-v2-md px-2 py-2 sm:py-3 text-center duration-v2-quick ${
                  isActive
                    ? "bg-v2-accent-700 text-white"
                    : "bg-v2-surface-950 text-v2-ink-300 hover:bg-v2-surface-800 hover:text-v2-ink-50"
                }`}
              >
                <div className="flex items-center justify-center gap-1">
                  <div className="font-v2-heading text-xs font-semibold uppercase tracking-wide">
                    Week {w}
                  </div>
                  {isDone && !isActive && (
                    <span className="text-[10px] text-v2-success-300" title="Completed Recently">✓</span>
                  )}
                </div>
                <div className={`font-v2-mono tabular-nums text-sm sm:text-lg font-bold ${isActive ? "" : "text-v2-ink-50"}`}>
                  {w === 1 ? "65/75/85" : w === 2 ? "70/80/90" : "75/85/95"}
                </div>
                {isActive && (
                  <div className="mt-1 font-v2-heading text-xs font-semibold uppercase tracking-wide truncate">
                    {weekTheme.name}
                  </div>
                )}
                {isDone && isActive && (
                   <div className="absolute top-1 right-1 h-2 w-2 rounded-full bg-white/40" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {!isMobileDevice && (
        <header className="varsity-banner flex flex-wrap justify-between items-center gap-5">
          <div>
            <div className="text-sm font-semibold">Cycle {cycleNumber} · Week {week} · {theme.name}</div>
            <h1 className="varsity-heading text-4xl my-1">{liftLabel}</h1>
            <p className="text-sm">{theme.focus} {theme.blurb}</p>
          </div>
          <dl className="flex gap-6">
            {quickStats.map(stat => (
              <div key={stat.label}>
                <dt className="text-xs font-semibold uppercase tracking-wide">{stat.label}</dt>
                <dd className="varsity-heading text-2xl">{stat.value}</dd>
              </div>
            ))}
          </dl>
        </header>
      )}

      <div className="grid gap-3 sm:gap-6 lg:grid-cols-3">
        <div className="space-y-3 sm:space-y-6 lg:col-span-2">
          <div className="rounded-v2-lg border border-v2-surface-800 bg-v2-surface-900 p-2 space-y-1.5 shadow-v2-elev-2 sm:p-6 sm:space-y-6">
            <div className="flex flex-col gap-2 border-b border-v2-surface-800 pb-2 sm:gap-3 sm:pb-4">
              <div className="flex items-center justify-between gap-2 sm:hidden">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="font-v2-heading text-lg font-bold uppercase tracking-[0.1em] text-v2-ink-50">{liftLabel}</h2>
                    <span className="bg-v2-surface-800 text-v2-ink-300 px-2 py-0.5 rounded-full font-v2-mono tabular-nums text-xs font-medium">C{cycleNumber} W{week}</span>
                    <span className="font-v2-mono tabular-nums text-xs text-v2-ink-500">TM {tm ?? '—'}</span>
                    <span className="font-v2-mono tabular-nums text-xs text-v2-ink-500">Best {prevBest > 0 ? prevBest : '—'}</span>
                  </div>
                  {modeSwitch}
                </div>
              <div className="sm:hidden"><SessionHelpTrigger onClick={() => setAiSheetTab("qa")} /></div>
              <div className="hidden sm:block">
                  <div className="flex flex-wrap items-center gap-2">
                    {modeSwitch}
                {targetUid ? (
                  <span className="inline-flex items-center gap-2 rounded-full bg-v2-accent-950/50 border border-v2-accent-800 px-3 py-1 font-v2-heading text-[11px] font-semibold uppercase tracking-[0.18em] text-v2-accent-300">
                    Viewing {activeAthleteName}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-2 rounded-full bg-v2-accent-950/50 border border-v2-accent-800 px-3 py-1 font-v2-heading text-[11px] font-semibold uppercase tracking-[0.18em] text-v2-accent-300">
                    Personal Session
                  </span>
                )}
                {isCoach && !targetUid ? (
                  <span className="inline-flex items-start gap-2 rounded-v2-md bg-v2-warn-950/40 border border-v2-warn-800 px-3 py-2 text-xs font-medium text-v2-warn-300">
                    No Athlete Selected. Log Your Own Session Or Pick Someone From The Roster To Load Their Plan.
                  </span>
                ) : null}
                <SessionHelpTrigger onClick={() => setAiSheetTab("qa")} />
                <button
                  type="button"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-v2-surface-800 bg-v2-surface-950 text-v2-ink-500 shadow-v2-elev-1 duration-v2-quick hover:border-v2-accent-600 hover:text-v2-accent-300"
                  onClick={() => setSessionSettingsOpen((prev) => !prev)}
                  aria-expanded={sessionSettingsOpen}
                  aria-label="Session settings"
                >
                  <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9.5 1.75h5l.73 2.2a7.5 7.5 0 012 .84l2.19-.79 2.5 4.33-1.85 1.33a7.6 7.6 0 010 2.68l1.85 1.33-2.5 4.33-2.19-.79a7.5 7.5 0 01-2 .84l-.73 2.2h-5l-.73-2.2a7.5 7.5 0 01-2-.84l-2.19.79-2.5-4.33 1.85-1.33a7.6 7.6 0 010-2.68l-1.85-1.33 2.5-4.33 2.19.79a7.5 7.5 0 012-.84l.73-2.2Z"
                    />
                    <circle cx="12" cy="12" r="3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                  </div>
                </div>
            </div>

            {sessionSettingsOpen && (
              <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-950 px-4 py-3 text-xs text-v2-ink-300">
                <div className="font-v2-heading text-[10px] uppercase tracking-[0.22em] text-v2-ink-500">Units</div>
                <div className="mt-1 flex items-center justify-between text-sm font-semibold text-v2-ink-50">
                  <span className="font-v2-mono tabular-nums">{unit.toUpperCase()}</span>
                  <span className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-ink-500">auto</span>
                </div>
              </div>
            )}

            <div className={`rounded-v2-md border border-v2-surface-800 bg-v2-surface-950 ${isMobileDevice ? 'p-3' : 'p-4'}`}>
              <div className="grid gap-2 md:grid-cols-[1fr_2fr_1fr]">
                <label className="min-w-0 flex flex-col gap-1 text-sm font-medium text-v2-ink-300">
                  <span className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-ink-500">Lift</span>
                  <select
                    className={`w-full min-h-touch rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 ${isMobileDevice ? 'py-2' : 'py-3'} text-base font-bold text-v2-ink-50 shadow-v2-elev-1 focus:border-v2-accent-600 focus:outline-none focus:ring-2 focus:ring-v2-accent-700/40 duration-v2-quick`}
                    value={lift}
                    onChange={(event) => {
                      setLift(event.target.value as Lift);
                      setLiftConfirmed(false);
                    }}
                  >
                    <option value="bench">Bench Press</option>
                    <option value="squat">Back Squat</option>
                    <option value="deadlift">Deadlift</option>
                  </select>
                </label>

                <div className="grid grid-cols-2 gap-4">
                  <label className="min-w-0 flex flex-col gap-1 text-sm font-medium text-v2-ink-300">
                    <span className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-ink-500">Cycle</span>
                    <select
                      className={`w-full min-h-touch rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 ${isMobileDevice ? 'py-2' : 'py-3'} text-base font-bold text-v2-ink-50 shadow-v2-elev-1 focus:border-v2-accent-600 focus:outline-none focus:ring-2 focus:ring-v2-accent-700/40 duration-v2-quick`}
                      value={cycle}
                      onChange={(event) => handleCycleChange(Number(event.target.value))}
                    >
                      <option value={1}>Cycle 1</option>
                      <option value={2}>Cycle 2</option>
                      <option value={3}>Cycle 3</option>
                    </select>
                  </label>

                  <label className="min-w-0 flex flex-col gap-1 text-sm font-medium text-v2-ink-300">
                    <span className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-ink-500">Week</span>
                    <select
                      className={`w-full min-h-touch rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 ${isMobileDevice ? 'py-2' : 'py-3'} text-base font-bold text-v2-ink-50 shadow-v2-elev-1 focus:border-v2-accent-600 focus:outline-none focus:ring-2 focus:ring-v2-accent-700/40 duration-v2-quick`}
                      value={week}
                      onChange={(event) => handleWeekChange(Number(event.target.value) as Week)}
                    >
                      <option value={1}>Week 1</option>
                      <option value={2}>Week 2</option>
                      <option value={3}>Week 3</option>
                    </select>
                  </label>
                </div>

                <div className="min-w-0 flex flex-col gap-1 text-sm font-medium text-v2-ink-300">
                  <span className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-ink-500">Training Max</span>
                  {tm && Number.isFinite(tm) ? (
                    <div className="inline-flex items-center justify-between rounded-v2-md border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 text-sm font-semibold text-v2-accent-300 shadow-v2-elev-1">
                      <span className="font-v2-mono tabular-nums">{tm} {unit}</span>
                      <span className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-accent-300">ready</span>
                    </div>
                  ) : (
                    <div className="rounded-v2-md border border-dashed border-v2-surface-800 px-3 py-2 text-sm text-v2-ink-500">
                      <button type="button" className="text-v2-accent-300 font-semibold underline" onClick={() => navigate("/calculator", { state: { lift } })}>Set in calculator</button>
                    </div>
                  )}
                </div>
              </div>
            </div>
            {!isMobileDevice && (
              <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-950 px-4 py-3 text-xs text-v2-ink-300">
                <strong>S</strong> Completed all reps · <strong>F</strong> Stopped early. Enter the reps completed.
              </div>
            )}

            <div className="space-y-1.5 sm:space-y-4">
              <div className="rounded-v2-md border border-v2-info-800 bg-v2-info-950/40 p-2 sm:p-4 shadow-v2-elev-1">
                <div className="hidden sm:flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div>
                      <p className="font-v2-heading text-sm font-semibold uppercase tracking-[0.14em] text-v2-info-300">Warm-Up Ramp</p>
                      <p className="text-xs text-v2-info-300/80">Prime The Groove With Smooth Sets.</p>
                    </div>
                    <span className="inline-flex items-center rounded-full bg-v2-surface-900 border border-v2-info-800 px-2 py-0.5 font-v2-heading text-[10px] font-semibold uppercase tracking-[0.22em] text-v2-info-300">
                      Warm-Up
                    </span>
                  </div>
                <div className="flex items-center gap-1.5 mb-1 sm:hidden">
                    <div className="font-v2-heading text-[11px] font-semibold text-v2-info-300 uppercase tracking-[0.22em]">Warm-Up</div>
                    <span className="font-v2-mono tabular-nums text-[10px] font-semibold text-v2-info-300 bg-v2-surface-900 border border-v2-info-800 rounded-full px-1.5 py-0.5">1–{warm.length}</span>
                  </div>
                <div className="space-y-1 sm:space-y-2">
                  {warm.map((set, index) => (
                    <SetRow
                      key={`warm-${index}`}
                      phase="Warm-up"
                      index={index}
                      set={set}
                      unit={unit}
                      repsLabel={set.repsDisplay}
                      outcome={warmOutcomes[index]}
                      onStatusChange={(status) => setWarmStatus(index, status)}
                      onActualChange={(value) => setWarmActual(index, value)}
                      onPlateCalc={(w) => setPlateCalcTarget(w)}
                      showActualInput
                      compact={isMobileDevice}
                    />
                  ))}
                  {warm.length === 0 && (
                    <div className="rounded-v2-sm border border-dashed border-v2-info-800 px-3 py-2 text-sm text-v2-info-300">
                      Add A Training Max To Unlock Warm-Ups.
                    </div>
                  )}
                </div>
              </div>

              <div className="rounded-v2-md border border-v2-accent-800 bg-v2-accent-950/50 p-2 sm:p-4 shadow-v2-elev-1">
                <div className="hidden sm:flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div>
                      <p className="font-v2-heading text-sm font-semibold uppercase tracking-[0.14em] text-v2-accent-300">Main Work</p>
                      <p className="text-xs text-v2-accent-300/80">Own Each Top Set And Log How It Felt.</p>
                    </div>
                    <span className="inline-flex items-center rounded-full bg-v2-surface-900 border border-v2-accent-800 px-2 py-0.5 font-v2-heading text-[10px] font-semibold uppercase tracking-[0.22em] text-v2-accent-300">
                      Work Sets
                    </span>
                  </div>
                <div className="flex items-center gap-1.5 mb-1 sm:hidden">
                    <div className="font-v2-heading text-[11px] font-semibold text-v2-accent-300 uppercase tracking-[0.22em]">Work Sets</div>
                    <span className="font-v2-mono tabular-nums text-[10px] font-semibold text-v2-accent-300 bg-v2-surface-900 border border-v2-accent-800 rounded-full px-1.5 py-0.5">{warm.length + 1}–{warm.length + work.length}</span>
                  </div>
                <div className="space-y-1 sm:space-y-2">
                  {work.map((set, index) => {
                    const isAMRAPRow = index === work.length - 1;
                    if (isAMRAPRow) {
                      return (
                        <Fragment key={`work-${index}`}>
                          <div className="flex items-center justify-between gap-2 rounded-v2-sm border border-v2-warn-800 bg-v2-warn-950/40 px-2 py-1.5 sm:hidden">
                          <button
                            type="button"
                            onClick={() => setPlateCalcTarget(set.weight)}
                            className="font-v2-mono tabular-nums text-xs font-semibold text-v2-warn-300 hover:text-v2-warn-100 duration-v2-quick"
                          >
                            {set.weight} {unit}
                          </button>
                          <span className="font-v2-heading text-[11px] font-semibold text-v2-warn-300 uppercase tracking-[0.22em]">AMRAP ↓</span>
                        </div>
                          <div className="hidden sm:flex items-center justify-between gap-3 rounded-v2-sm border border-v2-warn-800 bg-v2-warn-950/40 px-4 py-3">
                          <div className="flex items-center gap-4">
                            <span className="font-v2-mono tabular-nums text-sm font-bold text-v2-warn-300 w-6">{index + warm.length + 1}</span>
                            <button
                              type="button"
                              onClick={() => setPlateCalcTarget(set.weight)}
                              className="font-v2-mono tabular-nums text-base font-bold text-v2-warn-300 hover:text-v2-warn-100 duration-v2-quick"
                            >
                              {set.weight} <span className="font-v2-heading font-normal text-v2-warn-300 uppercase text-sm tracking-[0.14em]">{unit}</span>
                            </button>
                            <span className="font-v2-mono tabular-nums text-sm font-medium text-v2-warn-300">× {set.repsDisplay}</span>
                          </div>
                          <span className="font-v2-heading text-xs font-semibold text-v2-warn-300 uppercase tracking-[0.22em]">AMRAP — Enter Reps Below</span>
                        </div>
                        </Fragment>
                      );
                    }
                    return (
                      <SetRow
                        key={`work-${index}`}
                        phase="Work"
                        index={index + warm.length}
                        set={set}
                        unit={unit}
                        repsLabel={set.repsDisplay}
                        outcome={workOutcomes[index]}
                        onStatusChange={(status) => setWorkStatus(index, status)}
                        onActualChange={(value) => setWorkActual(index, value)}
                        onPlateCalc={(w) => setPlateCalcTarget(w)}
                        showActualInput
                        compact={isMobileDevice}
                      />
                    );
                  })}
                  {work.length === 0 && (
                    <div className="rounded-v2-sm border border-dashed border-v2-accent-800 px-3 py-2 text-sm text-v2-accent-300">
                      Add A Training Max To Populate The Working Weights.
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="rounded-v2-md border border-v2-warn-700 bg-v2-warn-950/60 p-2 shadow-v2-elev-2 space-y-1.5  sm:hidden">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="font-v2-heading text-[10px] font-semibold text-v2-warn-300 uppercase tracking-[0.18em] whitespace-nowrap">
                      AMRAP<br/><span className="font-v2-mono tabular-nums">{work.length > 0 ? Math.round((work[work.length - 1]?.pct ?? 0) * 100) : 0}%</span> TM
                    </span>
                    <AmrapVoiceTrigger compact onClick={() => setAiSheetTab("log")} />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => setAmrapReps(prev => Math.max(0, prev - 1))}
                      className="w-7 h-7 rounded-full bg-v2-surface-900 border border-v2-warn-700 text-base font-bold text-v2-warn-300 shadow-v2-elev-1 active:scale-95 flex items-center justify-center duration-v2-quick"
                    >
                      −
                    </button>
                    <div className="font-v2-mono tabular-nums text-xl font-bold text-v2-warn-300 w-8 text-center">{amrapReps}</div>
                    <button
                      onClick={() => setAmrapReps(prev => prev + 1)}
                      className="w-7 h-7 rounded-full bg-v2-surface-900 border border-v2-warn-700 text-base font-bold text-v2-warn-300 shadow-v2-elev-1 active:scale-95 flex items-center justify-center duration-v2-quick"
                    >
                      +
                    </button>
                  </div>
                  {amrapReps > 0 && est ? (
                    <div className="rounded-v2-sm px-2 py-1 bg-v2-success-600 text-v2-ink-50 text-center">
                      <div className="font-v2-heading text-[9px] uppercase tracking-[0.22em] opacity-85">Est 1RM</div>
                      <div className="font-v2-mono tabular-nums text-xs font-bold leading-tight">
                        {est} {unit}
                        {prFlag && (
                          <svg className="inline ml-1 w-3 h-3 text-v2-warn-300" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                            <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.719c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z"/>
                          </svg>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="w-8" />
                  )}
                </div>
                <button
                  className="min-h-touch w-full py-2 rounded-v2-md bg-v2-accent-700 hover:bg-v2-accent-800 disabled:bg-v2-surface-800 disabled:opacity-50 text-v2-ink-50 font-v2-heading uppercase tracking-[0.14em] font-bold text-sm shadow-v2-elev-1 active:scale-[0.98] duration-v2-quick"
                  onClick={() => void save()}
                  disabled={saving || !tm || amrapReps <= 0}
                >
                  {saving ? "Saving..." : amrapReps > 0 ? "Save Session" : "Enter Reps Above"}
                </button>
              </div>
            <div className="hidden sm:block space-y-4">
                <div className="rounded-v2-md border border-v2-warn-800 bg-v2-warn-950/40 p-4 shadow-v2-elev-1 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-v2-heading text-xs uppercase tracking-[0.18em] text-v2-warn-300 font-semibold">
                      Top Set AMRAP &amp; Notes
                    </span>
                    <AmrapVoiceTrigger onClick={() => setAiSheetTab("log")} />
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="flex flex-col gap-1 text-sm font-medium text-v2-warn-300">
                      <span className="font-v2-heading text-[10px] uppercase tracking-[0.22em] text-v2-warn-300">Last Set AMRAP Reps</span>
                      <input
                        className="rounded-v2-md border border-v2-warn-800 bg-v2-surface-900 px-3 py-2 font-v2-mono tabular-nums text-sm font-semibold text-v2-warn-300 shadow-v2-elev-1 focus:border-v2-warn-600 focus:outline-none focus:ring-2 focus:ring-v2-warn-700/40 duration-v2-quick"
                        type="number"
                        min={0}
                        value={amrapReps}
                        onChange={(event) => setAmrapReps(Number(event.target.value) || 0)}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm font-medium text-v2-warn-300">
                      <span className="font-v2-heading text-[10px] uppercase tracking-[0.22em] text-v2-warn-300">Session Notes</span>
                      <input
                        className="rounded-v2-md border border-v2-warn-800 bg-v2-surface-900 px-3 py-2 text-sm text-v2-ink-50 shadow-v2-elev-1 focus:border-v2-warn-600 focus:outline-none focus:ring-2 focus:ring-v2-warn-700/40 duration-v2-quick"
                        value={note}
                        onChange={(event) => setNote(event.target.value)}
                        placeholder="Form Cues, RPE, Reminders"
                      />
                    </label>
                  </div>
                </div>

                <div
                  className={`rounded-v2-md px-4 py-4 text-v2-ink-50 shadow-v2-elev-1 border ${
                    est ? "bg-v2-success-600 border-v2-success-700" : "bg-v2-surface-900 border-v2-surface-800"
                  }`}
                >
                  <div className="font-v2-heading text-xs uppercase tracking-[0.22em] text-v2-ink-50/85">Estimated 1RM</div>
                  <div className="font-v2-mono tabular-nums text-3xl font-bold">
                    {est ? `${est} ${unit}` : "Log Reps To Calculate"}
                  </div>
                  {prFlag && (
                    <div className="mt-1 font-v2-heading text-sm font-medium uppercase tracking-[0.14em] text-v2-ink-50">
                      New PR Unlocked! Record It Before You Forget.
                    </div>
                  )}
                </div>

                <button
                  className="min-h-touch-lg w-full py-3 text-base rounded-v2-md bg-v2-accent-700 hover:bg-v2-accent-800 disabled:bg-v2-surface-800 disabled:opacity-50 text-v2-ink-50 font-v2-heading uppercase tracking-[0.14em] font-bold shadow-v2-elev-1 duration-v2-quick"
                  onClick={() => void save()}
                  disabled={saving || !tm || amrapReps <= 0}
                >
                  {saving ? "Saving..." : "Save Session"}
                </button>
              </div>
          </div>
        </div>

        {!isMobileDevice && (
          <div className="rounded-v2-lg border border-v2-surface-800 bg-v2-surface-900 p-6 space-y-5 shadow-v2-elev-2">
            <div className="flex items-center justify-between">
              <h3 className="font-v2-heading text-lg font-bold uppercase tracking-[0.14em] text-v2-ink-50">Recent Sessions</h3>
              <span className="font-v2-heading text-[10px] uppercase tracking-[0.22em] text-v2-ink-500">{liftLabel}</span>
            </div>
            <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-950 p-3">
              <TrendMini values={estSeries} unit={unit} />
            </div>
            <ul className="space-y-3 text-sm text-v2-ink-300">
              {history.slice(-5).map((session, index) => {
                const weekColors: Record<number, string> = {
                  1: "bg-v2-info-950/60 text-v2-info-300 border-v2-info-800",
                  2: "bg-v2-success-950/60 text-v2-success-300 border-v2-success-800",
                  3: "bg-v2-warn-950/60 text-v2-warn-300 border-v2-warn-800",
                };
                const cycleLabel = session.cycle ?? 1;
                const isRemax = session.type === "remax";
                return (
                  <li key={index} className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-950 px-3 py-2 shadow-v2-elev-1">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2">
                        {isRemax ? (
                          <span className="inline-flex items-center rounded-v2-sm border border-v2-accent-800 bg-v2-accent-950/60 px-2 py-0.5 font-v2-heading text-[11px] font-bold uppercase tracking-[0.18em] text-v2-accent-300">
                            Remax
                          </span>
                        ) : (
                          <span className={`inline-flex items-center rounded-v2-sm border px-2 py-0.5 font-v2-mono tabular-nums text-[11px] font-bold ${weekColors[session.week] || weekColors[1]}`}>
                            C{cycleLabel} W{session.week}
                          </span>
                        )}
                        <span className="font-v2-mono tabular-nums font-semibold text-v2-ink-50">
                          {isRemax
                            ? `TM: ${session.tm ?? 0} ${session.unit} / Est 1RM: ${roundToPlate(
                                session.est1rm,
                                session.unit,
                                session.unit === "lb" ? 5 : 2.5
                              )} ${session.unit}`
                            : session.est1rm
                              ? `est1RM ${roundToPlate(
                                  session.est1rm,
                                  session.unit,
                                  session.unit === "lb" ? 5 : 2.5
                                )} ${session.unit}`
                              : "Logged"}
                        </span>
                      </div>
                      {session.pr ? (
                        <span className="inline-flex items-center rounded-full bg-v2-success-950/60 border border-v2-success-700 px-2 py-0.5 font-v2-heading text-[10px] font-semibold uppercase tracking-[0.22em] text-v2-success-300">
                          PR
                        </span>
                      ) : null}
                    </div>
                    {isRemax ? (
                      <div className="font-v2-mono tabular-nums text-xs text-v2-ink-500 mt-1">
                        {(session.amrap?.weight ?? 0) > 0
                          ? `${session.amrap?.weight} ${session.unit} × ${session.amrap?.reps}`
                          : `Est 1RM: ${roundToPlate(session.est1rm, session.unit, session.unit === "lb" ? 5 : 2.5)} ${session.unit}`}
                      </div>
                    ) : (
                      <div className="font-v2-mono tabular-nums text-xs text-v2-ink-500 mt-1">
                        AMRAP {session.amrap?.weight} x {session.amrap?.reps} {session.unit}
                      </div>
                    )}
                  </li>
                );
              })}
              {history.length === 0 && (
                <li className="rounded-v2-md border border-dashed border-v2-surface-800 px-3 py-3 text-sm text-v2-ink-500">
                  Log Your First Session To See Trends Here.
                </li>
              )}
            </ul>
          </div>
        )}
      </div>

      {!isMobileDevice && (
        <CoachTips
          week={week}
          amrapReps={amrapReps}
          unit={unit}
          tm={tm}
          est1rm={est}
          prevBest={prevBest}
          lastWeight={lastWorkWeight || 0}
          lift={lift}
        />
      )}
      </div>
    </div>
  );

}

type SetRowProps = {
  phase: "Warm-up" | "Work";
  index: number;
  set: {
    pct: number;
    weight: number;
    reps: number;
  };
  unit: Unit;
  repsLabel: string;
  outcome?: SetOutcome;
  onStatusChange: (status: "" | "S" | "F") => void;
  onActualChange: (value: string) => void;
  onPlateCalc: (weight: number) => void;
  showActualInput?: boolean;
  compact?: boolean;
};

function SetRow({
  phase,
  index,
  set,
  unit,
  repsLabel,
  outcome,
  onStatusChange,
  onActualChange,
  onPlateCalc,
  showActualInput = false,
  compact = false,
}: SetRowProps) {
  const status = outcome?.status ?? "";
  const weightLabel =
    set.weight && Number.isFinite(set.weight) ? `${set.weight}` : "-";
  const percentLabel = `${Math.round(set.pct * 100)}%`;

  if (compact) {
    const bgColor = phase === "Work" ? "bg-v2-accent-950/40" : "bg-v2-info-950/40";
    const borderColor = phase === "Work" ? "border-v2-accent-800" : "border-v2-info-800";
    const textColor = phase === "Work" ? "text-v2-accent-300" : "text-v2-info-300";
    return (
      <div className={`flex items-center justify-between gap-2 rounded-v2-sm border ${borderColor} ${bgColor} px-2 py-1`}>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onPlateCalc(set.weight)}
            className={`font-v2-mono tabular-nums text-xs font-bold ${textColor} hover:opacity-70 whitespace-nowrap duration-v2-quick`}
          >
            {weightLabel} {unit}
          </button>
          <span className={`font-v2-mono tabular-nums text-xs font-medium ${phase === "Work" ? "text-v2-accent-300/80" : "text-v2-info-300/80"}`}>× {repsLabel}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={phase + " set " + (index + 1) + " done"}
            aria-pressed={status === "S"}
            onClick={() => onStatusChange(status === "S" ? "" : "S")}
            className={`inline-flex h-10 w-10 items-center justify-center rounded-full border font-semibold duration-v2-quick ${
              status === "S"
                ? "border-v2-success-600 bg-v2-success-600 text-v2-ink-50"
                : "border-v2-surface-800 bg-v2-surface-900 text-v2-ink-500"
            }`}
          >
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={3}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={phase + " set " + (index + 1) + " failed"}
            aria-pressed={status === "F"}
            onClick={() => onStatusChange(status === "F" ? "" : "F")}
            className={`inline-flex h-10 w-10 items-center justify-center rounded-full border font-semibold duration-v2-quick ${
              status === "F"
                ? "border-v2-danger-600 bg-v2-danger-600 text-v2-ink-50"
                : "border-v2-surface-800 bg-v2-surface-900 text-v2-ink-500"
            }`}
          >
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={3}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        {showActualInput && status === "F" && (
          <input
            className="w-14 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 px-2 py-1 font-v2-mono tabular-nums text-sm text-v2-ink-50 focus:outline-none focus:ring-2 focus:ring-v2-accent-700/40 duration-v2-quick"
            type="number"
            aria-label={phase + " set " + (index + 1) + " reps completed"}
            min={0}
            value={outcome?.actualReps ?? ""}
            onChange={(event) => onActualChange(event.target.value)}
            placeholder="#"
          />
        )}
      </div>
    );
  }

  const accentClass =
    phase === "Work"
      ? "border-l-4 border-v2-accent-600 bg-v2-surface-900 shadow-v2-elev-1"
      : "border-l-4 border-v2-info-600 bg-v2-surface-900 shadow-v2-elev-1";

  return (
    <div
      className={`flex flex-wrap items-center gap-3 rounded-v2-md border border-v2-surface-800 px-4 py-3 ${accentClass}`}
    >
      <div className="min-w-[160px]">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 font-v2-heading text-[10px] font-semibold uppercase tracking-[0.22em] ${
              phase === "Work" ? "bg-v2-accent-950/60 text-v2-accent-300 border border-v2-accent-800" : "bg-v2-info-950/60 text-v2-info-300 border border-v2-info-800"
            }`}
          >
            {phase}
          </span>
          <span className="font-v2-heading text-[10px] uppercase tracking-[0.22em] text-v2-ink-500">Set {index + 1}</span>
        </div>
        <div className="flex items-center gap-2 mt-0.5">
          <div className="font-v2-mono tabular-nums text-sm font-semibold text-v2-ink-50">{weightLabel}</div>
          {set.weight > 0 && (
            <button
              type="button"
              onClick={() => onPlateCalc(set.weight)}
              className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-v2-surface-800 text-v2-ink-500 hover:bg-v2-accent-950/60 hover:text-v2-accent-300 duration-v2-quick"
              title="Show Plate Math"
              aria-label="Show Plate Math"
            >
              <svg className="h-3 w-3" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <ellipse cx="10" cy="5" rx="6" ry="2" />
                <path d="M4 5v4c0 1.1 2.69 2 6 2s6-.9 6-2V5" />
                <path d="M4 9v4c0 1.1 2.69 2 6 2s6-.9 6-2V9" />
                <path d="M4 13v2c0 1.1 2.69 2 6 2s6-.9 6-2v-2" />
              </svg>
            </button>
          )}
        </div>
        <div className="font-v2-mono tabular-nums text-xs text-v2-ink-500">
          {percentLabel} | {repsLabel} reps
        </div>
      </div>

      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          onClick={() => onStatusChange(status === "S" ? "" : "S")}
          className={`inline-flex h-8 w-8 items-center justify-center rounded-full border text-sm font-semibold duration-v2-quick ${
            status === "S"
              ? "border-v2-success-600 bg-v2-success-600 text-v2-ink-50 shadow-v2-elev-1"
              : "border-v2-surface-800 bg-v2-surface-950 text-v2-ink-500 hover:border-v2-success-600 hover:text-v2-success-300"
          }`}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => onStatusChange(status === "F" ? "" : "F")}
          className={`inline-flex h-8 w-8 items-center justify-center rounded-full border text-sm font-semibold duration-v2-quick ${
            status === "F"
              ? "border-v2-danger-600 bg-v2-danger-600 text-v2-ink-50 shadow-v2-elev-1"
              : "border-v2-surface-800 bg-v2-surface-950 text-v2-ink-500 hover:border-v2-danger-600 hover:text-v2-danger-300"
          }`}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      {showActualInput && status === "F" && (
        <div className="flex items-center gap-2 text-xs text-v2-ink-300">
          <span className="font-v2-heading font-semibold uppercase tracking-[0.18em]">Actual Reps</span>
          <input
            className="w-20 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 px-2 py-1 font-v2-mono tabular-nums text-sm text-v2-ink-50 shadow-v2-elev-1 focus:border-v2-accent-600 focus:outline-none focus:ring-2 focus:ring-v2-accent-700/40 duration-v2-quick"
            type="number"
            min={0}
            step={1}
            value={outcome?.actualReps ?? ""}
            onChange={(event) => onActualChange(event.target.value)}
            placeholder="0"
          />
        </div>
      )}
    </div>
  );
}
