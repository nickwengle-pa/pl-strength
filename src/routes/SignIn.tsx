import React, { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { type AuthError } from "firebase/auth";
import {
  AthleteAuthError,
  TEAM_DEFINITIONS,
  buildAthleteEmail,
  COACH_REAUTH_NOTICE_KEY,
  CoachSignInError,
  signInCoachWithCode,
  fb,
  fetchCoachTeamScopes,
  getStoredTeamSelection,
  loadProfileRemote,
  normalizePasscodeDigits,
  saveProfile,
  setStoredTeamSelection,
  setStoredTeamScopes,
  signInOrCreateAthleteAccount,
  updateCoachTeamScope,
  type Team,
  type RolesDocument,
} from "../lib/db";
import { doc, getDoc } from "firebase/firestore";
import { useOrg } from "../context/OrgContext";

const updateDisplayNameCache = (name: string) => {
  if (typeof window !== "undefined") {
    window.localStorage.setItem("pl-strength-display-name", name);
    window.dispatchEvent(new CustomEvent("pl-display-name-change", { detail: name }));
  }
};

type Mode = "athlete" | "coach";

type StatusMessage = { kind: "success" | "error"; text: string } | null;

function sanitizeName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

const normalizeCoachPasscode = (value: string) => value.trim().toUpperCase();
const buildCoachEmail = (firstName: string, lastName: string): string => {
  const canonical = `${firstName}${lastName}`.toLowerCase().replace(/[^a-z]/g, "");
  return `coach-${canonical}@pl.strength`;
};
const TEAM_OPTIONS: Array<{ label: string; value: Team | "" }> = [
  { label: "Select a team", value: "" },
  ...TEAM_DEFINITIONS.map((definition) => ({
    label: definition.label,
    value: definition.id,
  })),
];

export default function SignIn() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { org } = useOrg();
  const [mode, setMode] = useState<Mode | null>(null);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [passcode, setPasscode] = useState("");
  const [team, setTeam] = useState<Team | "">("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<StatusMessage>(null);

  const auth = fb.auth;

  // A coach who was signed in before sign-in moved to the server is sent back
  // here once (see resolveRolesFromDoc in lib/db). Tell them why.
  useEffect(() => {
    let flagged = false;
    try {
      flagged = window.sessionStorage.getItem(COACH_REAUTH_NOTICE_KEY) === "1";
      if (flagged) window.sessionStorage.removeItem(COACH_REAUTH_NOTICE_KEY);
    } catch {}
    if (!flagged) return;
    chooseSignInMode("coach");
    setMessage({
      kind: "success",
      text: "Coach Sign-In Was Updated. Enter Your Name And The Coach Code Once More.",
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const initial = searchParams.get("mode");
    if (initial === "athlete" || initial === "coach") {
      chooseSignInMode(initial as Mode);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  useEffect(() => {
    if (!org) {
      setMessage({ kind: "error", text: "Select Your School/Team First." });
      navigate("/", { replace: true });
    } else if (message?.kind === "error" && message.text.includes("Select Your School")) {
      setMessage(null);
    }
  }, [org, message, navigate]);

  const athleteEmail = useMemo(() => {
    const safeFirst = sanitizeName(firstName);
    const safeLast = sanitizeName(lastName);
    if (!safeFirst || !safeLast) return "";
    return buildAthleteEmail(safeFirst, safeLast);
  }, [firstName, lastName]);

  const coachEmail = useMemo(() => {
    const safeFirst = sanitizeName(firstName);
    const safeLast = sanitizeName(lastName);
    if (!safeFirst || !safeLast) return "";
    return buildCoachEmail(safeFirst, safeLast);
  }, [firstName, lastName]);

  const selectedTeamLabel = useMemo(() => {
    if (!team) return "No Team Selected Yet";
    return TEAM_DEFINITIONS.find((definition) => definition.id === team)?.label ?? team;
  }, [team]);

  const disabled = submitting;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = getStoredTeamSelection();
    if (stored) {
      setTeam(stored);
    }
  }, []);

  useEffect(() => {
    if (mode === null) {
      setTeam("");
    } else {
      setTeam(getStoredTeamSelection());
    }
    setPasscode("");
  }, [mode]);

  const resetSharedState = () => {
    setMessage(null);
    setSubmitting(false);
    setPasscode("");
  };

  const chooseSignInMode = (nextMode: Mode) => {
    resetSharedState();
    setFirstName("");
    setLastName("");
    setTeam(getStoredTeamSelection());
    setMode(nextMode);
  };

  const backToChooser = () => {
    resetSharedState();
    setFirstName("");
    setLastName("");
    setTeam("");
    setMode(null);
  };

  const persistProfile = async (
    uid: string | undefined,
    first: string,
    last: string,
    teamSelection: Team | ""
  ) => {
    if (!uid) return;
    const base = await loadProfileRemote(uid);
    const resolvedTeam = teamSelection ? teamSelection : base?.team;

    await saveProfile({
      uid,
      firstName: first,
      lastName: last,
      unit: base?.unit ?? "lb",
      team: resolvedTeam,
      tm: base?.tm ?? {},
      oneRm: base?.oneRm ?? {},
      accessCode: base?.accessCode ?? null,
      equipment: base?.equipment,
      liftWeeks: base?.liftWeeks,
      liftCycles: base?.liftCycles,
      currentWeek: base?.currentWeek ?? 1,
      currentCycle: base?.currentCycle ?? 1,
    }, { requireRemote: true });

    setStoredTeamSelection(resolvedTeam ?? "");

    updateDisplayNameCache(`${first} ${last}`);
  };

  const handleAthleteSignIn = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!auth) {
      setMessage({ kind: "error", text: "Firebase Auth Is Unavailable." });
      return;
    }
    const safeFirst = sanitizeName(firstName);
    const safeLast = sanitizeName(lastName);
    const digits = normalizePasscodeDigits(passcode);

    if (!safeFirst || !safeLast) {
      setMessage({ kind: "error", text: "Enter First And Last Name." });
      return;
    }
    if (digits.length !== 4) {
      setMessage({
        kind: "error",
        text: "Passcode Must Be 4 Digits. Ask Your Coach If You Forgot It.",
      });
      return;
    }

    if (!team) {
      setMessage({ kind: "error", text: "Select Your Team Before Signing In." });
      return;
    }

    setSubmitting(true);
    setMessage(null);
    try {
      const { profile, resolvedTeam: accountTeam } = await signInOrCreateAthleteAccount({
        firstName: safeFirst,
        lastName: safeLast,
        passcodeDigits: digits,
        team,
      });

      // Follow any junior-high -> varsity move-up instead of sticking the device on the old team.
      const resolvedTeam = (accountTeam || profile.team || team) as Team | "";
      setStoredTeamSelection(resolvedTeam ?? "");
      if (profile.teamScopes && profile.teamScopes.length > 0) {
        setStoredTeamScopes(profile.teamScopes);
      } else if (resolvedTeam) {
        setStoredTeamScopes([resolvedTeam]);
      }
      updateDisplayNameCache(`${profile.firstName} ${profile.lastName}`.trim());
      setMessage({
        kind: "success",
        text: "Signed In! You're Ready To Train.",
      });
      navigate("/", { replace: true });
    } catch (err: any) {
      if (err instanceof AthleteAuthError) {
        if (err.code === "auth/wrong-password") {
          setMessage({
            kind: "error",
            text: "Passcode Does Not Match. Ask Your Coach If You Need Help.",
          });
        } else if (err.code === "athlete-code/taken") {
          setMessage({
            kind: "error",
            text: "That Code Is Already Being Used By Another Athlete. Ask Your Coach For A Unique Code.",
          });
        } else if (err.code === "athlete-code/unavailable") {
          setMessage({
            kind: "error",
            text: "We Couldn't Verify That Code. Try Again In A Moment.",
          });
        } else if (err.code === "auth/unavailable") {
          setMessage({
            kind: "error",
            text: "Firebase Auth Is Unavailable.",
          });
        } else {
          setMessage({
            kind: "error",
            text: err.message || "We Could Not Sign You In.",
          });
        }
      } else {
        const code = (err as AuthError)?.code;
        const text =
          code === "auth/email-already-in-use"
            ? "That Athlete Already Exists. Double-Check Spelling Or The Passcode."
            : (err?.message ?? "We Could Not Sign You In.");
        setMessage({ kind: "error", text });
      }
    } finally {
      setPasscode("");
      setTeam("");
      setSubmitting(false);
    }
  };

const handleCoachSignIn = async (event: React.FormEvent) => {
  event.preventDefault();
  if (!auth) {
    setMessage({ kind: "error", text: "Firebase Auth Is Unavailable." });
    return;
  }
  const safeFirst = sanitizeName(firstName);
  const safeLast = sanitizeName(lastName);
  if (!safeFirst || !safeLast) {
    setMessage({ kind: "error", text: "Enter First And Last Name." });
    return;
  }
  if (!team) {
    setMessage({ kind: "error", text: "Select Your Team Before Signing In." });
    return;
  }
  const entered = normalizeCoachPasscode(passcode);
  if (!entered) {
    setMessage({ kind: "error", text: "Enter The Coach Passcode." });
    return;
  }

  setSubmitting(true);
  setMessage(null);

  // The server checks the code, grants the role and signs the coach in.
  let userUid: string;
  let isAdminOverride: boolean;
  try {
    const result = await signInCoachWithCode({
      firstName: safeFirst,
      lastName: safeLast,
      code: entered,
    });
    userUid = result.uid;
    isAdminOverride = result.isAdmin;
  } catch (err: any) {
    setMessage({
      kind: "error",
      text:
        err instanceof CoachSignInError
          ? err.message
          : err?.message ?? "We Could Not Sign You In.",
    });
    setSubmitting(false);
    return;
  }

  let allowedTeams: Team[] = [];

  // First check if this access code has previous team scopes
  try {
    const database = fb.db;
    if (!database) throw new Error("Firebase not available");
    const ref = doc(database, "roles", userUid);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const data = snap.data() as RolesDocument;
      const history = data.accessHistory?.[isAdminOverride ? "admin" : "coach"];
      if (history && history.teamScopes && history.teamScopes.length > 0) {
        allowedTeams = history.teamScopes as Team[];
        // If current team is valid, add it if not present
        if (team && !allowedTeams.includes(team as Team)) {
          allowedTeams = [...allowedTeams, team as Team];
        }
      }
    }
  } catch (err) {
    console.warn("Failed to check previous team scopes", err);
  }

  // If no history, use current team
  if (allowedTeams.length === 0 && team) {
    allowedTeams = [team as Team];
  }

  // NOTE: updateCoachTeamScope disabled - team scopes validation removed from Firestore rules
  // try {
  //   await updateCoachTeamScope(team, entered);
  // } catch (err) {
  //   console.warn("Failed to update coach team scope", err);
  // }

  try {
    const freshTeamScopes = await fetchCoachTeamScopes(userUid);
    if (freshTeamScopes.length > 0) {
      allowedTeams = freshTeamScopes;
    }
  } catch (err) {
    console.warn("Failed to fetch coach team scopes", err);
  }

  setStoredTeamScopes(allowedTeams);
  const resolvedActiveTeam =
    team && allowedTeams.includes(team as Team)
      ? (team as Team)
      : allowedTeams[0] ?? team ?? "";
  setStoredTeamSelection(resolvedActiveTeam ?? "");

  try {
    await persistProfile(userUid, safeFirst, safeLast, team);
  } catch (err) {
    console.warn("Failed to persist coach profile", err);
  } finally {
    setPasscode("");
    setTeam("");
    setSubmitting(false);
  }
  navigate("/", { replace: true });
};

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-3xl space-y-8">
        {/* Mode Selection - Large Cards */}
        {mode === null ? (
          <>
            <div className="text-center space-y-6">
              <div className="flex justify-center">
                <div className="w-24 h-24 rounded-full bg-white shadow-lg flex items-center justify-center">
                  <img src="/assets/dragon.png" alt="" className="w-20 h-20 object-contain" />
                </div>
              </div>
              <div className="space-y-2">
                <h1 className="text-3xl md:text-4xl font-black text-gray-900">
                  Purchase Line High School Strength Sign In
                </h1>
                <p className="text-sm text-gray-600">
                  Choose How You Want To Log In To Start Training.
                </p>
              </div>
            </div>

            <div className="grid gap-6 md:grid-cols-2">
              {/* Athlete Card */}
              <button
                type="button"
                onClick={() => chooseSignInMode("athlete")}
                className="rounded-2xl bg-rose-50 border-2 border-rose-300 px-8 py-6 text-center shadow-sm transition-all hover:shadow-md hover:bg-rose-100 focus:outline-none focus:ring-4 focus:ring-rose-200"
              >
                <h2 className="text-xl font-bold text-rose-800 tracking-wide">ATHLETE LOGIN</h2>
              </button>

              {/* Coach Card */}
              <button
                type="button"
                onClick={() => chooseSignInMode("coach")}
                className="rounded-2xl bg-rose-50 border-2 border-rose-300 px-8 py-6 text-center shadow-sm transition-all hover:shadow-md hover:bg-rose-100 focus:outline-none focus:ring-4 focus:ring-rose-200"
              >
                <h2 className="text-xl font-bold text-rose-800 tracking-wide">COACH LOGIN</h2>
              </button>
            </div>
          </>
        ) : (
          <>
            {/* Form View */}
            <div className="text-center space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                {mode === "athlete" ? "Athlete Login" : "Coach Login"}
              </p>
              <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-gray-900">
                {mode === "athlete" ? "Let's Get Training" : "Welcome Back, Coach"}
              </h1>
              <p className="text-sm text-gray-600">
                {mode === "athlete" 
                  ? "Enter Your Name And Team Code To Access Your Program"
                  : "Enter Your Credentials To Manage Your Team"
                }
              </p>
            </div>

            {message && (
              <div
                className={`rounded-2xl border px-4 py-3 text-sm ${
                  message.kind === "success"
                    ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                    : "border-rose-200 bg-rose-50 text-rose-700"
                }`}
              >
                {message.text}
              </div>
            )}

            <div className="rounded-[20px] border border-gray-200 bg-white p-6 shadow-lg md:p-8">
              <div className="flex items-center justify-between mb-6">
                <button
                  type="button"
                  className="inline-flex items-center gap-2 text-sm font-semibold text-gray-600 hover:text-gray-900 transition-colors"
                  onClick={backToChooser}
                  disabled={disabled}
                >
                  <span>{"<-"}</span>
                  Back To Selection
                </button>
                <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wide ${
                  mode === "athlete" 
                    ? "bg-blue-100 text-blue-700" 
                    : "bg-rose-100 text-rose-700"
                }`}>
                  {mode === "athlete" ? "Athlete" : "Coach"}
                </span>
              </div>

              {mode === "athlete" ? (
                <form className="space-y-4" onSubmit={handleAthleteSignIn}>
                  <div className="grid gap-4 md:grid-cols-2">
                    <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                      First Name
                      <input
                        className="field"
                        value={firstName}
                        onChange={(e) => setFirstName(e.target.value)}
                        placeholder="Jordan"
                        autoComplete="given-name"
                        disabled={disabled}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                      Last Name
                      <input
                        className="field"
                        value={lastName}
                        onChange={(e) => setLastName(e.target.value)}
                        placeholder="Taylor"
                        autoComplete="family-name"
                        disabled={disabled}
                      />
                    </label>
                  </div>

                  <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                    Team
                    <select
                      className="field"
                      value={team}
                      onChange={(e) => setTeam(e.target.value as Team | "")}
                      disabled={disabled}
                    >
                      {TEAM_OPTIONS.map((opt) => (
                        <option key={opt.label} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                    4-Digit Team Code
                    <input
                      className="field tracking-widest text-center text-lg font-bold"
                      type="tel"
                      value={passcode}
                      onChange={(e) => setPasscode(normalizePasscodeDigits(e.target.value))}
                      placeholder="1234"
                      inputMode="numeric"
                      maxLength={4}
                      disabled={disabled}
                    />
                  </label>

                  <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
                    <span className="font-medium">Your Team Email:</span>{" "}
                    <span className="font-semibold text-gray-900">
                      {athleteEmail || "firstname.lastname@pl.strength"}
                    </span>
                  </div>

                  <button
                    type="submit"
                    className="btn btn-primary w-full justify-center py-4 text-lg font-bold"
                    disabled={disabled}
                  >
                    {submitting ? "Signing In..." : "Sign In"}
                  </button>
                </form>
              ) : (
                <form className="space-y-4" onSubmit={handleCoachSignIn}>
                  <div className="grid gap-4 md:grid-cols-2">
                    <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                      First Name
                      <input
                        className="field"
                        value={firstName}
                        onChange={(e) => setFirstName(e.target.value)}
                        placeholder="Jordan"
                        autoComplete="given-name"
                        disabled={disabled}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                      Last Name
                      <input
                        className="field"
                        value={lastName}
                        onChange={(e) => setLastName(e.target.value)}
                        placeholder="Taylor"
                        autoComplete="family-name"
                        disabled={disabled}
                      />
                    </label>
                  </div>

                  <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                    Team
                    <select
                      className="field"
                      value={team}
                      onChange={(e) => setTeam(e.target.value as Team | "")}
                      disabled={disabled}
                    >
                      {TEAM_OPTIONS.map((opt) => (
                        <option key={opt.label} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
                    Coach Passcode
                    <input
                      className="field tracking-widest text-center text-lg font-bold"
                      value={passcode}
                      onChange={(e) => setPasscode(normalizeCoachPasscode(e.target.value))}
                      placeholder="FIREUP"
                      maxLength={32}
                      disabled={disabled}
                    />
                  </label>

                  <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
                    <span className="font-medium">Your Coach Email:</span>{" "}
                    <span className="font-semibold text-gray-900">
                      {coachEmail || "coach-firstlast@pl.strength"}
                    </span>
                  </div>

                  <p className="text-xs text-gray-500 text-center">
                    Ask Your Program Admin For The Coach Passcode
                  </p>

                  <button
                    type="submit"
                    className="btn btn-primary w-full justify-center py-4 text-lg font-bold"
                    disabled={disabled}
                  >
                    {submitting ? "Signing In..." : "Sign In As Coach"}
                  </button>
                </form>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
