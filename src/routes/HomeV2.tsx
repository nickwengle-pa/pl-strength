import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useActiveAthlete } from "../context/ActiveAthleteContext";
import {
  fetchAthleteSessions,
  fetchLastAttendanceCheckinDates,
  isInactiveOnTeam,
  listRoster,
  loadProfileRemote,
  loadAttendanceSheet,
  subscribeToTeamSessions,
  ensureAnon,
  getStoredTeamSelection,
  TEAM_DEFINITIONS,
  loadAttendanceTeamStatus,
  loadAthleteAttendanceCheckin,
  submitAthleteAttendanceCheckin,
  selfCheckInToAttendanceSheet,
  subscribeExerciseLibraryStatus,
  normalizeTeam,
  subscribeProgramOutline,
  type ProgramOutlineRecord,
  formatTeamLabel,
  type AttendanceCheckin,
  type AttendanceSheet,
  type SessionRecord,
  type RosterEntry,
  type Profile,
  type Team,
  type Lift,
} from "../lib/db";
import { roundToPlate } from "../lib/tm";
import OnboardingWizard from "../components/OnboardingWizard";
import { getScheduledLift, LIFT_NAMES } from "../lib/liftSchedule";
import { useDevice } from "../lib/device";

const VIDEO_UPDATE_GLOW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const ABBREVIATIONS = [
  {
    code: "TM",
    title: "Training Max",
    detail:
      "Weight You Could Lift For Around 2-3 Hard Reps. Every Plan And Sheet Uses This Number.",
  },
  {
    code: "1RM",
    title: "One-Rep Max",
    detail: "The Heaviest Weight You Can Lift Once With Solid Form.",
  },
  {
    code: "AMRAP",
    title: "As Many Reps As Possible",
    detail: "Push The Set, But Stop While You Still Have 1-2 Good Reps Left.",
  },
  {
    code: "PR",
    title: "Personal Record",
    detail: "Your Best Lift So Far. New PRs Mean Progress - Celebrate Them.",
  },
  {
    code: "RPE",
    title: "Rate of Perceived Exertion",
    detail: "How Tough A Set Feels From 1-10. RPE 8 Means About Two Reps Left.",
  },
  {
    code: "% Bar",
    title: "Percent of TM",
    detail:
      "Sheets Show Weights As A Percent Of Your TM So You Know What Plates To Load.",
  },
];

type AthleteActivity = {
  uid: string;
  name: string;
  recentSessions: SessionRecord[];
  lastWorkout?: number;
  lastCheckin?: number;
  lastProfileUpdate?: number;
  lastActivity?: number;
  weekCount: number;
  prCount: number;
};

type AthleteCheckinViewState = {
  team: Team;
  date: string;
  scheduled: boolean;
  locked: boolean;
  nextSession: { key: string; label: string } | null;
  checkin: AttendanceCheckin | null;
};

const formatLocalDateInput = (value: Date): string => {
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60000);
  const year = local.getFullYear();
  const month = `${local.getMonth() + 1}`.padStart(2, "0");
  const day = `${local.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const formatTimeAgo = (timestamp: number): string => {
  const now = Date.now();
  const diff = now - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);

  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  return new Date(timestamp).toLocaleDateString();
};

export default function HomeV2() {
  const navigate = useNavigate();
  const device = useDevice();
  const { isCoach } = useActiveAthlete();
  const [athleteActivity, setAthleteActivity] = useState<AthleteActivity[]>([]);
  const [loadingActivity, setLoadingActivity] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState<boolean>(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [schedule, setSchedule] = useState<ProgramOutlineRecord["liftWeeks"]>();
  useEffect(() => {
    if (!isCoach) return subscribeProgramOutline((record) => setSchedule(record?.liftWeeks));
  }, [isCoach]);
  const scheduledLift = getScheduledLift(schedule, profile?.currentWeek);
  const [teamSelection, setTeamSelection] = useState<Team | "">(() => getStoredTeamSelection());
  const [checkinState, setCheckinState] = useState<AthleteCheckinViewState | null>(null);
  const [loadingCheckinState, setLoadingCheckinState] = useState(false);
  const [submittingCheckin, setSubmittingCheckin] = useState(false);
  const [checkinError, setCheckinError] = useState<string | null>(null);
  const [selfCheckinStatus, setSelfCheckinStatus] = useState<"idle" | "loading" | "present" | "error">("idle");
  const [selfCheckinError, setSelfCheckinError] = useState<string | null>(null);
  const [attendanceSheets, setAttendanceSheets] = useState<AttendanceSheet[]>([]);
  const [loadingAttendance, setLoadingAttendance] = useState(false);
  const [liveSessionFeed, setLiveSessionFeed] = useState<Array<SessionRecord & { athleteId: string }>>([]);
  const [showVideoUpdateGlow, setShowVideoUpdateGlow] = useState(false);
  const isMobileLayout = device.isMobile || (device.isTouch && !device.isDesktop);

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

  // Load profile and check if onboarding should show (for athletes)
  useEffect(() => {
    (async () => {
      try {
        const uid = await ensureAnon();
        const p = await loadProfileRemote(uid);
        setProfile(p);

        // Show onboarding if athlete has no TM set (first-time user)
        if (!isCoach && p) {
          const hasSkippedOnboarding = localStorage.getItem("pl-onboarding-skipped");
          const hasTM = p.tm && Object.keys(p.tm).length > 0;
          if (!hasTM && !hasSkippedOnboarding) {
            setShowOnboarding(true);
          }
        }
      } catch (err) {
        console.debug('Could not load profile', err);
      }
    })();
  }, [isCoach, teamSelection]);

  useEffect(() => {
    if (isCoach || !profile?.uid) {
      setCheckinState(null);
      setLoadingCheckinState(false);
      setCheckinError(null);
      return;
    }

    const resolvedTeam = normalizeTeam(
      profile.team || profile.teamAnchor || teamSelection || ""
    );
    // Graduated or left this team: they keep their history but no longer
    // check in to its attendance sheet.
    if (!resolvedTeam || isInactiveOnTeam(profile, resolvedTeam)) {
      setCheckinState(null);
      setLoadingCheckinState(false);
      setCheckinError(null);
      return;
    }

    const today = formatLocalDateInput(new Date());
    let active = true;
    setLoadingCheckinState(true);
    setCheckinError(null);

    (async () => {
      try {
        const status = await loadAttendanceTeamStatus(resolvedTeam);
        const scheduled = status.dates.includes(today);
        const sessionsForDate = scheduled ? status.sessionsByDate?.[today] ?? [] : [];
        const sessionLocks = scheduled ? status.sessionLocks?.[today] ?? {} : {};
        const nextSession =
          sessionsForDate.find((session) => sessionLocks[session.key] !== true) ?? null;
        const locked = scheduled ? !nextSession : false;
        const checkin = scheduled
          ? await loadAthleteAttendanceCheckin(resolvedTeam, today, profile.uid)
          : null;
        if (!active) return;
        setCheckinState({
          team: resolvedTeam,
          date: today,
          scheduled,
          locked,
          nextSession,
          checkin,
        });
      } catch (err) {
        if (!active) return;
        console.debug("Could Not Load Attendance Check-In State", err);
        setCheckinError("Could Not Load Today's Check-In Status.");
        setCheckinState({
          team: resolvedTeam,
          date: today,
          scheduled: false,
          locked: false,
          nextSession: null,
          checkin: null,
        });
      } finally {
        if (active) {
          setLoadingCheckinState(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [isCoach, profile?.uid, profile?.team, profile?.teamAnchor, teamSelection]);

  // Self-checkin status check for non-football athletes
  useEffect(() => {
    if (isCoach || !profile?.uid) {
      setSelfCheckinStatus("idle");
      return;
    }
    const resolvedTeam = normalizeTeam(profile.team || profile.teamAnchor || teamSelection || "");
    if (!resolvedTeam || isInactiveOnTeam(profile, resolvedTeam)) return;
    const teamDef = TEAM_DEFINITIONS.find((d) => d.id === resolvedTeam);
    if (!teamDef || teamDef.sport === "football") return; // football uses the other flow

    // Check if already marked present today
    let active = true;
    setSelfCheckinStatus("loading");
    setSelfCheckinError(null);
    (async () => {
      try {
        const sheet = await loadAttendanceSheet(resolvedTeam);
        const today = formatLocalDateInput(new Date());
        const firstName = (profile.firstName ?? "").trim().toLowerCase();
        const lastName = (profile.lastName ?? "").trim().toLowerCase();
        const athleteEntry = sheet.athletes.find(
          (a) => (a.uid && a.uid === profile.uid) ||
            (firstName && lastName &&
              a.firstName.trim().toLowerCase() === firstName &&
              a.lastName.trim().toLowerCase() === lastName)
        );
        const alreadyPresent = athleteEntry
          ? sheet.records[athleteEntry.id]?.[today] === true
          : false;
        if (active) setSelfCheckinStatus(alreadyPresent ? "present" : "idle");
      } catch {
        if (active) setSelfCheckinStatus("idle");
      }
    })();
    return () => { active = false; };
  }, [isCoach, profile?.uid, profile?.team, profile?.teamAnchor, teamSelection]);

  // Load athlete activity for coaches
  useEffect(() => {
    if (!isCoach) return;

    (async () => {
      setLoadingActivity(true);
      try {
        const roster = await listRoster();
        const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

        // Get coach's team to filter athletes
        const coachTeam = teamSelection;
        const coachTeamDef = coachTeam ? TEAM_DEFINITIONS.find(def => def.id === coachTeam) : null;
        const relatedTeams = coachTeamDef
          ? TEAM_DEFINITIONS
            .filter(
              (definition) =>
                definition.sport === coachTeamDef.sport &&
                definition.program === coachTeamDef.program
            )
            .map((definition) => definition.id as Team)
          : coachTeam
            ? [coachTeam]
            : [];
        const attendanceActivity: Record<string, number> = {};
        if (relatedTeams.length > 0) {
          const checkinMaps = await Promise.all(
            relatedTeams.map((teamId) => fetchLastAttendanceCheckinDates(teamId))
          );
          checkinMaps.forEach((map) => {
            Object.entries(map).forEach(([uid, timestamp]) => {
              if (!attendanceActivity[uid] || timestamp > attendanceActivity[uid]) {
                attendanceActivity[uid] = timestamp;
              }
            });
          });
        }

        const activities = await Promise.all(
          roster
            // Athletes are users without coach or admin roles
            .filter((r: RosterEntry) => !r.roles?.includes('coach') && !r.roles?.includes('admin'))
            // Filter by coach's sport/program (e.g., football varsity sees all football, not basketball)
            .filter((r: RosterEntry) => {
              const rowTeams = r.teamScopes && r.teamScopes.length > 0
                ? r.teamScopes
                : r.team
                  ? [r.team]
                  : [];
              if (!coachTeamDef || rowTeams.length === 0) return true; // Show all if no team filter
              return rowTeams.some((teamId) => {
                const athleteTeamDef = TEAM_DEFINITIONS.find(def => def.id === teamId);
                if (!athleteTeamDef) return false;
                // Match sport and program (allows varsity coach to see both varsity and JH in same sport)
                return athleteTeamDef.sport === coachTeamDef.sport &&
                  athleteTeamDef.program === coachTeamDef.program;
              });
            })
            .map(async (athlete: RosterEntry) => {
              try {
                const sessions = await fetchAthleteSessions(
                  athlete.uid,
                  12,
                  coachTeam || undefined
                );
                const recentSessions = sessions.filter(s => (s.createdAt || 0) >= oneWeekAgo);
                const prCount = sessions.filter(s => s.pr).length;
                const lastWorkout = sessions.length > 0 ? Math.max(...sessions.map(s => s.createdAt || 0)) : undefined;
                const lastCheckin = attendanceActivity[athlete.uid];
                const lastProfileUpdate =
                  athlete.updatedBy && athlete.updatedBy !== athlete.uid
                    ? undefined
                    : athlete.updatedAt;
                const lastActivity =
                  Math.max(lastWorkout ?? 0, lastCheckin ?? 0, lastProfileUpdate ?? 0) || undefined;

                return {
                  uid: athlete.uid,
                  name: [athlete.firstName, athlete.lastName].filter(Boolean).join(' ') || athlete.uid,
                  recentSessions,
                  lastWorkout,
                  lastCheckin,
                  lastProfileUpdate,
                  lastActivity,
                  weekCount: recentSessions.length,
                  prCount,
                };
              } catch (err) {
                console.debug('Could not load sessions for', athlete.uid);
                const lastCheckin = attendanceActivity[athlete.uid];
                const lastProfileUpdate =
                  athlete.updatedBy && athlete.updatedBy !== athlete.uid
                    ? undefined
                    : athlete.updatedAt;
                return {
                  uid: athlete.uid,
                  name: [athlete.firstName, athlete.lastName].filter(Boolean).join(' ') || athlete.uid,
                  recentSessions: [],
                  lastCheckin,
                  lastProfileUpdate,
                  lastActivity: Math.max(lastCheckin ?? 0, lastProfileUpdate ?? 0) || undefined,
                  weekCount: 0,
                  prCount: 0,
                };
              }
            })
        );

        setAthleteActivity(activities);
      } catch (err) {
        console.debug('Could not load team activity', err);
      } finally {
        setLoadingActivity(false);
      }
    })();
  }, [isCoach, teamSelection]);

  // Load attendance sheets for coach dashboard
  useEffect(() => {
    if (!isCoach) return;
    const coachTeam = teamSelection;
    const coachTeamDef = coachTeam ? TEAM_DEFINITIONS.find(def => def.id === coachTeam) : null;
    const relatedTeams = coachTeamDef
      ? TEAM_DEFINITIONS
        .filter(
          (definition) =>
            definition.sport === coachTeamDef.sport &&
            definition.program === coachTeamDef.program
        )
        .map((definition) => definition.id as Team)
      : coachTeam
        ? [coachTeam]
        : [];
    if (relatedTeams.length === 0) {
      setAttendanceSheets([]);
      return;
    }
    let active = true;
    setLoadingAttendance(true);
    Promise.all(relatedTeams.map((teamId) => loadAttendanceSheet(teamId)))
      .then((sheets) => {
        if (active) setAttendanceSheets(sheets);
      })
      .catch((err) => {
        console.debug("Could not load attendance sheets for dashboard", err);
      })
      .finally(() => {
        if (active) setLoadingAttendance(false);
      });
    return () => { active = false; };
  }, [isCoach, teamSelection]);

  // Real-time subscription to team sessions for live activity feed
  useEffect(() => {
    if (!isCoach) {
      setLiveSessionFeed([]);
      return;
    }
    const team = teamSelection as Team | undefined;
    if (!team) return;

    const unsubscribe = subscribeToTeamSessions(
      team,
      (sessions) => {
        setLiveSessionFeed(sessions);
      },
      { count: 50 }
    );

    return unsubscribe;
  }, [isCoach, teamSelection]);

  // Athlete-only video update highlight: glow for 7 days after the latest exercise library update.
  useEffect(() => {
    if (isCoach || !profile?.uid) {
      setShowVideoUpdateGlow(false);
      return;
    }

    const unsubscribe = subscribeExerciseLibraryStatus(({ updatedAtMs }) => {
      if (!updatedAtMs) {
        setShowVideoUpdateGlow(false);
        return;
      }
      const ageMs = Date.now() - updatedAtMs;
      setShowVideoUpdateGlow(ageMs >= 0 && ageMs <= VIDEO_UPDATE_GLOW_WINDOW_MS);
    });

    return unsubscribe;
  }, [isCoach, profile?.uid]);

  const totalWorkouts = athleteActivity.reduce((sum, a) => sum + a.weekCount, 0);
  const recentPRs = athleteActivity.flatMap(a =>
    a.recentSessions.filter(s => s.pr).map(s => ({ athlete: a.name, session: s }))
  ).sort((a, b) => (b.session.createdAt || 0) - (a.session.createdAt || 0));

  // Compute attendance stats from sheets
  const attendanceStats = useMemo(() => {
    const now = new Date();
    const todayStr = formatLocalDateInput(now);
    // Monday of current week
    const day = now.getDay();
    const offsetToMonday = (day + 6) % 7;
    const monday = new Date(now);
    monday.setDate(monday.getDate() - offsetToMonday);
    const mondayStr = formatLocalDateInput(monday);
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);
    const sundayStr = formatLocalDateInput(sunday);

    let weekDates: string[] = [];
    let todayDates: string[] = [];
    let totalAthletes = 0;
    let weekAttended = 0;
    let weekPossible = 0;
    let todayPresent = 0;
    let todayTotal = 0;
    const unchecked: { key: string; name: string; team: Team }[] = [];
    const todaySessions: string[] = [];
    const athleteWeekAttendance: Record<string, { attended: number; possible: number }> = {};
    const athleteOverallAttendance: Record<string, { attended: number; possible: number }> = {};
    const inactiveAthletes: { name: string; daysSince: number }[] = [];

    attendanceSheets.forEach((sheet) => {
      const sheetWeekDates = sheet.dates.filter(d => d >= mondayStr && d <= sundayStr);
      const sheetTodayDates = sheet.dates.filter(d => d === todayStr);
      weekDates = weekDates.concat(sheetWeekDates);
      todayDates = todayDates.concat(sheetTodayDates);
      totalAthletes += sheet.athletes.length;

      // Today's session labels
      sheetTodayDates.forEach(d => {
        const sessions = sheet.sessionsByDate?.[d] ?? [];
        sessions.forEach(s => {
          if (!todaySessions.includes(s.label)) todaySessions.push(s.label);
        });
      });

      sheet.athletes.forEach((athlete) => {
        const records = sheet.records[athlete.id] ?? {};

        // Week attendance
        let athleteWeekAtt = 0;
        let athleteWeekPoss = 0;
        sheetWeekDates.forEach(d => {
          athleteWeekPoss += 1;
          if (records[d] === true) {
            athleteWeekAtt += 1;
          }
        });
        weekAttended += athleteWeekAtt;
        weekPossible += athleteWeekPoss;

        const key = athlete.uid || athlete.id;
        if (!athleteWeekAttendance[key]) {
          athleteWeekAttendance[key] = { attended: 0, possible: 0 };
        }
        athleteWeekAttendance[key].attended += athleteWeekAtt;
        athleteWeekAttendance[key].possible += athleteWeekPoss;

        // Overall attendance (last 30 days for "needs attention")
        const thirtyDaysAgo = new Date(now);
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        const thirtyDaysAgoStr = formatLocalDateInput(thirtyDaysAgo);
        let overallAtt = 0;
        let overallPoss = 0;
        sheet.dates.forEach(d => {
          if (d >= thirtyDaysAgoStr) {
            overallPoss += 1;
            if (records[d] === true) overallAtt += 1;
          }
        });
        if (!athleteOverallAttendance[key]) {
          athleteOverallAttendance[key] = { attended: 0, possible: 0 };
        }
        athleteOverallAttendance[key].attended += overallAtt;
        athleteOverallAttendance[key].possible += overallPoss;

        // Today's present count
        sheetTodayDates.forEach(d => {
          todayTotal += 1;
          if (records[d] === true) todayPresent += 1;
          else unchecked.push({
            key: sheet.team + ":" + athlete.id,
            name: [athlete.firstName, athlete.lastName].filter(Boolean).join(" ") || "Unnamed athlete",
            team: sheet.team,
          });
        });

        // Athletes with no attendance in 14+ days
        const attendedDates = sheet.dates.filter(d => records[d] === true).sort();
        const lastAttended = attendedDates.length > 0 ? attendedDates[attendedDates.length - 1] : null;
        if (lastAttended) {
          const lastDate = new Date(`${lastAttended}T12:00:00`);
          const daysSince = Math.floor((now.getTime() - lastDate.getTime()) / (24 * 60 * 60 * 1000));
          if (daysSince >= 14) {
            const name = `${athlete.firstName} ${athlete.lastName}`.trim();
            if (!inactiveAthletes.some(a => a.name === name)) {
              inactiveAthletes.push({ name, daysSince });
            }
          }
        } else if (
          sheet.dates.length > 0 &&
          now.getTime() - new Date(`${sheet.dates.slice().sort()[0]}T12:00:00`).getTime() >=
            14 * 24 * 60 * 60 * 1000
        ) {
          // Never attended, on a sheet that has been running for two weeks or
          // more. A sheet that just started (a new season) flags nobody yet.
          const name = `${athlete.firstName} ${athlete.lastName}`.trim();
          if (!inactiveAthletes.some(a => a.name === name)) {
            inactiveAthletes.push({ name, daysSince: 999 });
          }
        }
      });
    });

    const weekAttPct = weekPossible > 0 ? Number(((weekAttended / weekPossible) * 100).toFixed(1)) : 0;
    const weekSessionCount = weekDates.length;
    const athletesPresentThisWeek = Object.values(athleteWeekAttendance).filter(a => a.attended > 0).length;

    // Low attendance athletes (below 70% in last 30 days with at least 3 possible sessions)
    const lowAttendanceAthletes: { name: string; pct: number }[] = [];
    attendanceSheets.forEach((sheet) => {
      sheet.athletes.forEach((athlete) => {
        const key = athlete.uid || athlete.id;
        const overall = athleteOverallAttendance[key];
        if (overall && overall.possible >= 3) {
          const pct = Number(((overall.attended / overall.possible) * 100).toFixed(1));
          if (pct < 70) {
            const name = `${athlete.firstName} ${athlete.lastName}`.trim();
            if (!lowAttendanceAthletes.some(a => a.name === name)) {
              lowAttendanceAthletes.push({ name, pct });
            }
          }
        }
      });
    });
    lowAttendanceAthletes.sort((a, b) => a.pct - b.pct);
    inactiveAthletes.sort((a, b) => b.daysSince - a.daysSince);

    return {
      weekAttPct,
      weekSessionCount,
      athletesPresentThisWeek,
      totalAthletes,
      todayPresent,
      todayTotal,
      unchecked,
      todaySessions,
      todayScheduled: todayDates.length > 0,
      lowAttendanceAthletes: lowAttendanceAthletes.slice(0, 5),
      inactiveAthletes: inactiveAthletes.slice(0, 5),
      athleteWeekAttendance,
    };
  }, [attendanceSheets]);

  const handleOnboardingComplete = () => {
    setShowOnboarding(false);
    localStorage.setItem("pl-onboarding-skipped", "true");
  };

  const checkinTeamLabel = checkinState ? formatTeamLabel(checkinState.team) : "";
  const checkinDateLabel = checkinState
    ? new Date(`${checkinState.date}T12:00:00`).toLocaleDateString("en-US", {
      weekday: "long",
      month: "short",
      day: "numeric",
    })
    : "";
  const checkinStatus = checkinState?.checkin?.status ?? null;
  const checkinSessionLabel =
    checkinState?.checkin?.sessionLabel ?? checkinState?.nextSession?.label ?? "";
  const showCheckinPanel =
    !isCoach &&
    !!profile &&
    (loadingCheckinState ||
      !!checkinError ||
      Boolean(checkinState?.checkin) ||
      Boolean(checkinState?.scheduled));

  const handleAthleteCheckIn = async () => {
    if (!profile || !checkinState) return;
    if (!checkinState.scheduled) {
      setCheckinError("No Lift-Day Attendance Is Open Right Now.");
      return;
    }
    if (checkinState.locked) {
      setCheckinError("No Sessions Available Right Now.");
      return;
    }
    if (checkinState.checkin) {
      return;
    }

    setSubmittingCheckin(true);
    setCheckinError(null);

    try {
      const created = await submitAthleteAttendanceCheckin({
        team: checkinState.team,
        date: checkinState.date,
        uid: profile.uid,
        firstName: profile.firstName,
        lastName: profile.lastName,
      });
      setCheckinState((prev) =>
        prev
          ? {
            ...prev,
            checkin: created,
          }
          : prev
      );
    } catch (err: any) {
      const code = err?.message ?? "";
      if (code === "attendance/checkin-closed") {
        setCheckinError("Check-In Is Closed For Today.");
      } else if (code === "attendance/date-locked") {
        setCheckinError("No Sessions Available Right Now.");
      } else if (
        err?.code === "permission-denied" ||
        /missing or insufficient permissions/i.test(code)
      ) {
        setCheckinError("Check-In Permission Failed. Sign Out, Sign Back In, Then Try Again.");
      } else {
        setCheckinError(err?.message ?? "Could Not Submit Attendance Check-In.");
      }
      try {
        const latest = await loadAthleteAttendanceCheckin(
          checkinState.team,
          checkinState.date,
          profile.uid
        );
        setCheckinState((prev) =>
          prev
            ? {
              ...prev,
              checkin: latest,
            }
            : prev
        );
      } catch (_) {
        // ignore follow-up refresh errors
      }
    } finally {
      setSubmittingCheckin(false);
    }
  };

  const handleSelfCheckIn = async () => {
    if (!profile?.uid) return;
    const resolvedTeam = normalizeTeam(profile.team || profile.teamAnchor || teamSelection || "");
    if (!resolvedTeam) return;
    setSelfCheckinStatus("loading");
    setSelfCheckinError(null);
    try {
      await selfCheckInToAttendanceSheet({
        team: resolvedTeam,
        uid: profile.uid,
        firstName: profile.firstName,
        lastName: profile.lastName,
      });
      setSelfCheckinStatus("present");
    } catch (err: any) {
      setSelfCheckinStatus("error");
      setSelfCheckinError(err?.message ?? "Could not check in. Try again.");
    }
  };

  // Determine if this athlete is on a non-football team (self-checkin flow)
  const selfCheckinTeam = (() => {
    if (isCoach || !profile) return null;
    const resolved = normalizeTeam(profile.team || profile.teamAnchor || teamSelection || "");
    if (!resolved || isInactiveOnTeam(profile, resolved)) return null;
    const def = TEAM_DEFINITIONS.find((d) => d.id === resolved);
    if (!def || def.sport === "football") return null;
    return resolved;
  })();

  const getLiftStatus = (lift: Lift) => {
    const hasLiftWeekMap = Boolean(
      profile?.liftWeeks && Object.keys(profile.liftWeeks).length > 0
    );
    const hasLiftCycleMap = Boolean(
      profile?.liftCycles && Object.keys(profile.liftCycles).length > 0
    );
    const week =
      profile?.liftWeeks?.[lift] ??
      (!hasLiftWeekMap ? profile?.currentWeek : undefined) ??
      1;
    const cycle =
      profile?.liftCycles?.[lift] ??
      (!hasLiftCycleMap ? profile?.currentCycle : undefined) ??
      1;
    return { week, cycle };
  };

  const openLift = (lift: Lift) => {
    const hasMax = (profile?.tm?.[lift] ?? 0) > 0;
    navigate(hasMax ? "/session" : "/calculator", { state: { lift } });
  };

  const dateLabel = new Date().toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
  const ChevronRight = ({ className = "w-5 h-5" }: { className?: string }) => (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
    </svg>
  );

  const ChevronDown = ({ className = "w-4 h-4" }: { className?: string }) => (
    <svg className={className} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );

  const AccentBar = ({ className = "h-px w-5 bg-v2-accent-700" }: { className?: string }) => (
    <div className={className} aria-hidden="true" />
  );

  return (
    <div className="pb-12 text-v2-ink-50 font-v2-body">
      {showOnboarding && profile && (
        <OnboardingWizard onComplete={handleOnboardingComplete} unit={profile.unit} />
      )}

      <div className={`mx-auto px-4 py-5 ${isCoach ? "max-w-6xl" : "max-w-2xl"}`}>
        {isCoach && (
          <div>
            <div className="flex flex-wrap justify-between items-end gap-3 mb-5">
              <div>
                <p className="uppercase text-xs font-bold tracking-wider text-v2-accent-300">{dateLabel} · Coach</p>
                <h1 className="mt-1 font-v2-heading">Team dashboard</h1>
              </div>
              <button type="button" className="flex min-h-touch items-center gap-3 border border-v2-surface-700 rounded-v2-sm px-4 font-semibold bg-v2-surface-900"
                onClick={() => navigate("/roster")}>Roster <ChevronRight className="w-4 h-4" /></button>
            </div>
            {loadingAttendance ? (
              <p role="status" className="py-6">Loading attendance…</p>
            ) : (
              <section className="mb-4">
                <div className="varsity-banner flex flex-wrap items-center gap-4 justify-between">
                  <div>
                    <h2 className="uppercase text-sm font-semibold tracking-wider">Today’s attendance</h2>
                    {attendanceStats.todayScheduled ? (
                      <>
                        <div className="flex items-baseline gap-2 mt-1">
                          <strong className="text-5xl varsity-heading">{attendanceStats.todayPresent} / {attendanceStats.todayTotal}</strong>
                          <span className="font-semibold">present</span>
                        </div>
                        <p className="text-sm mt-1">{attendanceStats.todaySessions.join(" · ")}</p>
                      </>
                    ) : <p className="mt-1 text-xl font-semibold">No sessions scheduled today</p>}
                  </div>
                  <button type="button" className="bg-[#fff] text-black font-bold px-4 min-h-touch rounded-v2-sm flex items-center gap-2"
                    onClick={() => navigate("/attendance")}>Open attendance <ChevronRight className="h-4 w-4" /></button>
                </div>
                {attendanceStats.unchecked.length > 0 && (
                  <details className="bg-v2-surface-900 border border-v2-surface-800">
                    <summary className="cursor-pointer px-4 py-3 font-semibold">
                      {attendanceStats.unchecked.length} yet to be marked present
                    </summary>
                    <ul className="px-4 pb-3 grid gap-x-6 md:grid-cols-2 max-h-60 overflow-y-auto">
                      {attendanceStats.unchecked.map((a) => (
                        <li className="py-2 border-t border-v2-surface-800 flex justify-between gap-4" key={a.key}>
                          {a.name} <span className="text-sm text-v2-ink-400">{formatTeamLabel(a.team)}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>
            )}
            {(loadingActivity || loadingAttendance) ? (
              <p role="status" className="py-6">Loading team activity…</p>
            ) : (
              <>
                <dl className="mb-4 grid grid-cols-6 gap-y-4 border-y border-v2-surface-800 py-4 sm:grid-cols-5">
                  {[
                    ["Attendance", attendanceStats.weekSessionCount ? `${attendanceStats.weekAttPct}%` : "—", "This week"],
                    ["Lift days", attendanceStats.weekSessionCount, "This week"],
                    ["Present", attendanceStats.athletesPresentThisWeek, `Of ${attendanceStats.totalAthletes} this week`],
                    ["Workouts", totalWorkouts, "Last 7 days"],
                    ["PRs", recentPRs.length, "Last 7 days"],
                  ].map(([label, value, range]) => (
                    <div key={label} className="text-center col-span-2 [&:nth-last-child(-n+2)]:col-span-3 sm:!col-span-1">
                      <dt className="text-xs font-bold uppercase tracking-wider text-v2-ink-400">{label}</dt>
                      <dd className="varsity-heading text-3xl my-1">{value}</dd>
                      <dd className="text-xs text-v2-ink-400">{range}</dd>
                    </div>
                  ))}
                </dl>
                {/* Needs Attention Alert */}
                {(attendanceStats.lowAttendanceAthletes.length > 0 || attendanceStats.inactiveAthletes.length > 0) && (
                  <details className="group mb-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950/60 px-4 py-3">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <AccentBar className="h-px w-4 bg-v2-warn-500" />
                        <h3 className="font-v2-heading text-v2-sm uppercase tracking-[0.18em] text-v2-ink-100">Needs Attention</h3>
                        <span className="rounded-v2-full bg-v2-warn-500/20 px-2 py-0.5 font-v2-mono tabular-nums text-[10px] font-semibold text-v2-warn-500">
                          {attendanceStats.lowAttendanceAthletes.length + attendanceStats.inactiveAthletes.length}
                        </span>
                      </div>
                      <ChevronDown className="h-4 w-4 text-v2-ink-500 transition-transform group-open:rotate-180" />
                    </summary>
                    <div className="mt-3 space-y-2">
                      {attendanceStats.lowAttendanceAthletes.length > 0 && (
                        <div>
                          <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.22em] text-v2-ink-500">Low Attendance (Last 30 Days)</div>
                          {attendanceStats.lowAttendanceAthletes.map((a) => (
                            <div key={`low-${a.name}`} className="mb-1 flex items-center justify-between rounded-v2-sm border border-v2-danger-600/40 bg-v2-danger-600/10 px-3 py-1.5 text-v2-xs">
                              <span className="font-medium text-v2-ink-100">{a.name}</span>
                              <span className="font-v2-mono tabular-nums font-semibold text-v2-danger-300">{a.pct}%</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {attendanceStats.inactiveAthletes.length > 0 && (
                        <div>
                          <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.22em] text-v2-ink-500">Inactive (14+ Days Since Last Attendance)</div>
                          {attendanceStats.inactiveAthletes.map((a) => (
                            <div key={`inactive-${a.name}`} className="mb-1 flex items-center justify-between rounded-v2-sm border border-v2-warn-500/40 bg-v2-warn-500/10 px-3 py-1.5 text-v2-xs">
                              <span className="font-medium text-v2-ink-100">{a.name}</span>
                              <span className="font-v2-mono tabular-nums font-semibold text-v2-warn-500">{a.daysSince >= 999 ? 'Never' : `${a.daysSince}d ago`}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </details>
                )}

                {/* Live Activity Feed */}
                <div className="mb-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950/60 px-3 py-2">
                  <div className="mb-2 flex items-center gap-2">
                    {liveSessionFeed.length > 0 && (
                      <span className="relative flex h-2 w-2">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-v2-success-600 opacity-75"></span>
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-v2-success-600"></span>
                      </span>
                    )}
                    <AccentBar className="h-px w-4 bg-v2-info-600" />
                    <h3 className="font-v2-heading text-v2-sm uppercase tracking-[0.18em] text-v2-ink-100">Live Activity</h3>
                    <span className="font-v2-mono tabular-nums text-[10px] text-v2-ink-500">{liveSessionFeed.length} recent session{liveSessionFeed.length !== 1 ? "s" : ""}</span>
                  </div>
                  {isMobileLayout ? (
                    <div className="space-y-1.5">
                      {liveSessionFeed.slice(0, 12).map((session, idx) => {
                        const athlete = athleteActivity.find(a => a.uid === session.athleteId);
                        const name = athlete
                          ? athlete.name
                          : session.athleteId.slice(0, 8);
                        const timeAgo = session.createdAt
                          ? formatTimeAgo(session.createdAt)
                          : "";
                        const amrapLabel = session.amrap
                          ? `${session.amrap.weight}x${session.amrap.reps}`
                          : "-";
                        const estLabel = session.est1rm ? `${Math.round(session.est1rm)}` : "-";
                        return (
                          <div
                            key={`${session.id}-${idx}`}
                            className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 px-2.5 py-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="truncate text-v2-xs font-semibold text-v2-ink-100">
                                {name}
                                {session.pr && (
                                  <span className="ml-1 font-v2-mono text-[10px] text-v2-warn-500">PR</span>
                                )}
                              </div>
                              <div className="font-v2-mono tabular-nums text-[11px] text-v2-ink-500">{timeAgo}</div>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-v2-ink-300 font-v2-body">
                              <span className="rounded-v2-sm bg-v2-surface-800 px-1.5 py-0.5 capitalize">{session.lift}</span>
                              <span className="font-v2-mono tabular-nums">W{session.week}</span>
                              <span className="font-v2-mono tabular-nums">AMRAP {amrapLabel}</span>
                              <span className="font-v2-mono tabular-nums">Est {estLabel}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="max-h-60 overflow-x-auto overflow-y-auto">
                      <table className="w-full text-v2-xs">
                        <thead className="sticky top-0 bg-v2-surface-900">
                          <tr className="text-[10px] uppercase tracking-[0.18em] text-v2-ink-500">
                            <th className="px-1.5 py-1 text-left font-medium">Athlete</th>
                            <th className="px-1.5 py-1 text-left font-medium">Lift</th>
                            <th className="px-1.5 py-1 text-center font-medium">Wk</th>
                            <th className="px-1.5 py-1 text-right font-medium">AMRAP</th>
                            <th className="px-1.5 py-1 text-right font-medium">Est 1RM</th>
                            <th className="px-1.5 py-1 text-right font-medium">When</th>
                          </tr>
                        </thead>
                        <tbody>
                          {liveSessionFeed.slice(0, 20).map((session, idx) => {
                            const athlete = athleteActivity.find(a => a.uid === session.athleteId);
                            const name = athlete
                              ? athlete.name
                              : session.athleteId.slice(0, 8);
                            const timeAgo = session.createdAt
                              ? formatTimeAgo(session.createdAt)
                              : "";
                            const liftColor =
                              session.lift === "squat" ? "bg-v2-accent-700"
                                : session.lift === "bench" ? "bg-v2-info-600"
                                  : "bg-v2-warn-500";
                            return (
                              <tr
                                key={`${session.id}-${idx}`}
                                className="border-t border-v2-surface-800 transition-colors hover:bg-v2-surface-800/40"
                              >
                                <td className="whitespace-nowrap px-1.5 py-1 font-medium text-v2-ink-100">
                                  {name}
                                  {session.pr && <span className="ml-1 font-v2-mono text-[10px] text-v2-warn-500" title="PR">&#9733;</span>}
                                </td>
                                <td className="whitespace-nowrap px-1.5 py-1">
                                  <span className="inline-flex items-center gap-1">
                                    <span className={`inline-block h-1.5 w-1.5 rounded-full ${liftColor}`}></span>
                                    <span className="capitalize text-v2-ink-300">{session.lift}</span>
                                  </span>
                                </td>
                                <td className="px-1.5 py-1 text-center font-v2-mono tabular-nums text-v2-ink-500">{session.week}</td>
                                <td className="whitespace-nowrap px-1.5 py-1 text-right font-v2-mono tabular-nums text-v2-ink-300">
                                  {session.amrap ? `${session.amrap.weight}×${session.amrap.reps}` : "-"}
                                </td>
                                <td className="px-1.5 py-1 text-right font-v2-mono tabular-nums font-medium text-v2-ink-100">
                                  {session.est1rm ? Math.round(session.est1rm) : "-"}
                                </td>
                                <td className="whitespace-nowrap px-1.5 py-1 text-right font-v2-mono tabular-nums text-v2-ink-500">{timeAgo}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Recent PRs - Compact Collapsible */}
                {recentPRs.length > 0 && (
                  <details className="group rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950/60 px-4 py-3" open={typeof window !== 'undefined' && window.innerWidth >= 768}>
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <AccentBar className="h-px w-4 bg-v2-warn-500" />
                        <h3 className="font-v2-heading text-v2-sm uppercase tracking-[0.18em] text-v2-ink-100">Recent PRs</h3>
                        <span className="rounded-v2-full bg-v2-warn-500/20 px-2 py-0.5 font-v2-mono tabular-nums text-[10px] font-semibold text-v2-warn-500">
                          {recentPRs.length}
                        </span>
                      </div>
                      <ChevronDown className="h-4 w-4 text-v2-ink-500 transition-transform group-open:rotate-180" />
                    </summary>
                    <div className="mt-3 space-y-1">
                      {recentPRs.slice(0, 5).map((pr, idx) => (
                        <div
                          key={idx}
                          className="flex flex-col gap-1 rounded-v2-sm border border-v2-success-600/40 bg-v2-success-600/10 px-3 py-2 text-v2-xs sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div>
                            <span className="font-semibold text-v2-ink-100">{pr.athlete}</span>
                            <span className="ml-2 uppercase tracking-wider text-v2-ink-500">{pr.session.lift} • Wk{pr.session.week}</span>
                          </div>
                          <div className="font-v2-mono tabular-nums font-semibold text-v2-success-300">
                            {pr.session.amrap?.reps || 0}×{pr.session.amrap?.weight || 0} → {roundToPlate(pr.session.est1rm || 0, pr.session.unit, pr.session.unit === "lb" ? 5 : 2.5)} {pr.session.unit}
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </>
            )}
          </div>
        )}

        {/* Athlete View - V2 Athletic Minimalism */}
        {!isCoach && profile && (
          <div className="space-y-4">
            {showCheckinPanel && (
              <div className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    <AccentBar className="h-px w-6 bg-v2-accent-700" />
                    <h2 className="font-v2-heading text-v2-sm uppercase tracking-[0.22em] text-v2-accent-300">
                      Lift Day Check-In
                    </h2>
                  </div>
                  {checkinState && (
                    <span className="rounded-v2-full bg-v2-surface-800 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-v2-ink-300">
                      {checkinTeamLabel}
                    </span>
                  )}
                </div>

                {checkinState && (
                  <p className="sr-only">
                    {checkinDateLabel}
                  </p>
                )}

                {loadingCheckinState ? (
                  <p className="mt-3 text-v2-sm text-v2-ink-300">Checking Today's Attendance Window...</p>
                ) : checkinError ? (
                  <p className="mt-3 text-v2-sm font-semibold text-v2-danger-300">{checkinError}</p>
                ) : checkinState?.checkin ? (
                  <div className="mt-3 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-800 px-3 py-2">
                    <p role="status" className="text-v2-sm font-semibold text-v2-ink-50">
                      {checkinState?.team === "football-junior-high" && checkinStatus !== "rejected"
                        ? "You're Checked In."
                        : checkinStatus === "approved"
                          ? "Coach Marked You Present."
                          : checkinStatus === "rejected"
                            ? "Coach Marked This Check-In As Not Present."
                            : "You're Checked In. Coach Verification Is Pending."}
                    </p>
                    {checkinSessionLabel && (
                      <p className="mt-1 text-v2-xs font-semibold uppercase tracking-[0.18em] text-v2-accent-300">
                        Session: {checkinSessionLabel}
                      </p>
                    )}
                  </div>
                ) : checkinState?.scheduled && !checkinState.locked ? (
                  <div className="mt-3 space-y-3">
                    <p className="text-v2-sm text-v2-ink-200">
                      {checkinState.nextSession?.label ? checkinState.nextSession.label + " · " : ""}Check in from the weight room.
                    </p>
                    <button
                      type="button"
                      className="w-full min-h-touch-lg rounded-v2-md bg-v2-accent-700 px-4 py-3 font-v2-heading text-v2-base font-bold uppercase tracking-[0.18em] text-v2-ink-50 transition-colors duration-v2-quick hover:bg-v2-accent-800 active:bg-v2-accent-900 disabled:cursor-not-allowed disabled:opacity-65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-v2-accent-500 focus-visible:ring-offset-2 focus-visible:ring-offset-v2-surface-950"
                      onClick={handleAthleteCheckIn}
                      disabled={submittingCheckin}
                    >
                      {submittingCheckin ? "Submitting..." : "Check In Now"}
                    </button>
                  </div>
                ) : checkinState?.scheduled && checkinState.locked ? (
                  <p className="mt-3 text-v2-sm font-semibold text-v2-warn-500">
                    No Sessions Available Right Now.
                  </p>
                ) : null}
              </div>
            )}

            {/* Self Check-In Panel — non-football teams */}
            {selfCheckinTeam && (
              <div className="rounded-v2-md border border-v2-success-600/60 bg-v2-surface-900 p-5 shadow-v2-elev-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    <AccentBar className="h-px w-6 bg-v2-success-600" />
                    <h2 className="font-v2-heading text-v2-sm uppercase tracking-[0.22em] text-v2-success-300">
                      Lift Day Check-In
                    </h2>
                  </div>
                  <span className="rounded-v2-full bg-v2-surface-800 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-v2-ink-300">
                    {formatTeamLabel(selfCheckinTeam)}
                  </span>
                </div>
                <p className="mt-2 text-v2-xs uppercase tracking-[0.18em] text-v2-ink-500">
                  {new Date().toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })}
                </p>

                {selfCheckinStatus === "loading" ? (
                  <p className="mt-3 text-v2-sm text-v2-ink-300">Loading...</p>
                ) : selfCheckinStatus === "present" ? (
                  <div className="mt-3 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-800 px-3 py-2">
                    <p className="text-v2-sm font-semibold text-v2-success-300">You're Checked In For Today.</p>
                    <p className="mt-0.5 text-v2-xs text-v2-ink-500">Attendance recorded. Keep lifting.</p>
                  </div>
                ) : selfCheckinStatus === "error" ? (
                  <div className="mt-3 space-y-2">
                    <p className="text-v2-sm font-semibold text-v2-danger-300">{selfCheckinError ?? "Check-in failed. Try again."}</p>
                    <button
                      type="button"
                      className="w-full min-h-touch-lg rounded-v2-md bg-v2-success-600 px-4 py-3 font-v2-heading text-v2-base font-bold uppercase tracking-[0.18em] text-v2-ink-50 transition-colors duration-v2-quick hover:bg-v2-success-600/90 disabled:opacity-65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-v2-success-600 focus-visible:ring-offset-2 focus-visible:ring-offset-v2-surface-950"
                      onClick={handleSelfCheckIn}
                    >
                      Retry Check In
                    </button>
                  </div>
                ) : (
                  <div className="mt-3 space-y-3">
                    <p className="text-v2-sm text-v2-ink-200">Tap when you're in the weight room to mark yourself present.</p>
                    <button
                      type="button"
                      className="w-full min-h-touch-lg rounded-v2-md bg-v2-success-600 px-4 py-3 font-v2-heading text-v2-base font-bold uppercase tracking-[0.18em] text-v2-ink-50 transition-colors duration-v2-quick hover:bg-v2-success-600/90 active:brightness-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-v2-success-600 focus-visible:ring-offset-2 focus-visible:ring-offset-v2-surface-950"
                      onClick={handleSelfCheckIn}
                    >
                      Check In Now
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-end flex-wrap justify-between gap-2">
              <div>
                <div className="text-xs font-bold uppercase tracking-wider text-v2-accent-300">{dateLabel}</div>
                <h1 className="font-v2-heading break-words mt-1">Hi, {profile.firstName || "Athlete"}</h1>
              </div>
              <button className="min-h-touch font-semibold text-v2-accent-300 underline underline-offset-4"
                onClick={() => navigate("/program-outline")}>Daily lifts</button>
            </div>
            {scheduledLift && (
              <section className="varsity-banner">
                <p className="text-sm font-semibold">Today · Cycle {getLiftStatus(scheduledLift).cycle} · Week {getLiftStatus(scheduledLift).week}</p>
                <h2 className="varsity-heading text-4xl my-2">{LIFT_NAMES[scheduledLift]}</h2>
                {!!profile.tm?.[scheduledLift] && (
                  <p>{profile.tm[scheduledLift]} {profile.unit} training max</p>
                )}
                <button type="button" className="flex items-center justify-between mt-4 px-4 w-full min-h-[48px] rounded-v2-sm bg-[#fff] text-black font-bold"
                  onClick={() => openLift(scheduledLift)}>
                  {profile.tm?.[scheduledLift] ? "Start workout" : "Set training max"} <ChevronRight />
                </button>
              </section>
            )}
            <div className="grid grid-cols-2 gap-2">
              <button className="bg-v2-surface-900 border border-v2-surface-800 px-3 py-3 rounded-v2-sm text-left"
                onClick={() => navigate("/turf")}>
                <span className="block uppercase tracking-wider font-semibold text-xs text-v2-ink-400">Before lifting</span>
                <span className="text-lg font-bold">Turf warmup</span>
              </button>
              <button className="bg-v2-surface-900 border border-v2-surface-800 px-3 py-3 rounded-v2-sm text-left"
                onClick={() => navigate("/accessory")}>
                <span className="block uppercase tracking-wider font-semibold text-xs text-v2-ink-400">After lifting</span>
                <span className="text-lg font-bold">Accessories</span>
              </button>
            </div>
            <section>
              <h2 className="varsity-heading text-2xl py-2">Choose a lift</h2>
              {(["squat","bench","deadlift"] as Lift[]).map((lift) => {
                const { week, cycle } = getLiftStatus(lift);
                const max = profile?.tm?.[lift];
                return (
                  <button key={lift} type="button" className="flex items-center justify-between gap-2 py-3 w-full text-left border-t border-v2-surface-800 hover:text-v2-accent-300"
                    onClick={() => openLift(lift)}>
                    <span className="flex-1">
                      <span className="block font-bold text-lg">{LIFT_NAMES[lift]}</span>
                      <span className="text-v2-ink-400 text-sm">Cycle {cycle} · Week {week}</span>
                    </span>
                    <strong>{max ? `${max} ${profile.unit} TM` : "Set up TM"}</strong>
                    <ChevronRight className="h-5 w-5 text-v2-accent-300" />
                  </button>
                );
              })}
            </section>

            {/* Quick Links - only show if TMs are set */}
            {(profile?.tm?.squat || profile?.tm?.bench || profile?.tm?.deadlift) && (
              <div className="flex flex-wrap justify-center gap-2 pt-2">
                <button
                  onClick={() => navigate('/progress')}
                  className="min-h-touch rounded-v2-sm border border-v2-surface-700 bg-transparent px-4 py-2 text-v2-xs font-semibold uppercase tracking-[0.18em] text-v2-ink-300 transition-colors duration-v2-quick hover:border-v2-accent-700 hover:text-v2-ink-50"
                >
                  Progress
                </button>
                <button
                  onClick={() => navigate('/calculator')}
                  className="min-h-touch rounded-v2-sm border border-v2-surface-700 bg-transparent px-4 py-2 text-v2-xs font-semibold uppercase tracking-[0.18em] text-v2-ink-300 transition-colors duration-v2-quick hover:border-v2-accent-700 hover:text-v2-ink-50"
                >
                  Calculator
                </button>
                <button
                  onClick={() => navigate('/program-outline')}
                  className="min-h-touch rounded-v2-sm border border-v2-surface-700 bg-transparent px-4 py-2 text-v2-xs font-semibold uppercase tracking-[0.18em] text-v2-ink-300 transition-colors duration-v2-quick hover:border-v2-accent-700 hover:text-v2-ink-50"
                >
                  Daily Lifts
                </button>
                <button
                  onClick={() => navigate('/exercises')}
                  className={[
                    "relative min-h-touch rounded-v2-sm border px-4 py-2 text-v2-xs font-semibold uppercase tracking-[0.18em] transition-colors duration-v2-quick",
                    showVideoUpdateGlow
                      ? "border-v2-success-600 text-v2-success-300 hover:border-v2-success-600 hover:text-v2-ink-50"
                      : "border-v2-surface-700 text-v2-ink-300 hover:border-v2-accent-700 hover:text-v2-ink-50",
                  ].join(" ")}
                >
                  Videos
                  {showVideoUpdateGlow && (
                    <span className="absolute -right-1 -top-1 rounded-v2-full bg-v2-success-600 px-1.5 py-0.5 text-[9px] font-black text-v2-surface-950">
                      NEW
                    </span>
                  )}
                </button>
              </div>
            )}

            {/* Cheat Sheet - Hidden by default, moved to bottom */}
            <details className="group mt-8">
              <summary className="flex cursor-pointer list-none items-center justify-center gap-2 py-2 text-v2-sm uppercase tracking-[0.18em] text-v2-ink-500 transition-colors duration-v2-quick hover:text-v2-ink-200">
                <span>What do TM, AMRAP, 1RM mean?</span>
                <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" />
              </summary>
              <div className="mt-3 grid gap-2">
                {ABBREVIATIONS.slice(0, 4).map((item) => (
                  <div
                    key={item.code}
                    className="flex items-start gap-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 px-4 py-3"
                  >
                    <span className="min-w-[50px] font-v2-heading text-v2-base font-black uppercase text-v2-accent-300">
                      {item.code}
                    </span>
                    <span className="font-v2-body text-v2-sm text-v2-ink-300">{item.detail}</span>
                  </div>
                ))}
              </div>
            </details>
          </div>
        )}
      </div>
    </div>
  );
}
