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

// ── All logic below is identical to SignIn.tsx — only JSX changes ──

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

export default function SignInV2() {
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
    if (stored) setTeam(stored);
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
    if (!auth) { setMessage({ kind: "error", text: "Firebase Auth Is Unavailable." }); return; }
    const safeFirst = sanitizeName(firstName);
    const safeLast = sanitizeName(lastName);
    const digits = normalizePasscodeDigits(passcode);
    if (!safeFirst || !safeLast) { setMessage({ kind: "error", text: "Enter First And Last Name." }); return; }
    if (digits.length !== 4) {
      setMessage({ kind: "error", text: "Passcode Must Be 4 Digits. Ask Your Coach If You Forgot It." });
      return;
    }
    if (!team) { setMessage({ kind: "error", text: "Select Your Team Before Signing In." }); return; }
    setSubmitting(true);
    setMessage(null);
    try {
      const { profile, resolvedTeam: accountTeam } = await signInOrCreateAthleteAccount({ firstName: safeFirst, lastName: safeLast, passcodeDigits: digits, team });
      // Follow any junior-high -> varsity move-up instead of sticking the device on the old team.
      const resolvedTeam = (accountTeam || profile.team || team) as Team | "";
      setStoredTeamSelection(resolvedTeam ?? "");
      if (profile.teamScopes && profile.teamScopes.length > 0) {
        setStoredTeamScopes(profile.teamScopes);
      } else if (resolvedTeam) {
        setStoredTeamScopes([resolvedTeam]);
      }
      updateDisplayNameCache(`${profile.firstName} ${profile.lastName}`.trim());
      setMessage({ kind: "success", text: "Signed In! You're Ready To Train." });
      navigate("/", { replace: true });
    } catch (err: any) {
      if (err instanceof AthleteAuthError) {
        if (err.code === "auth/wrong-password") {
          setMessage({ kind: "error", text: "Passcode Does Not Match. Ask Your Coach If You Need Help." });
        } else if (err.code === "athlete-code/taken") {
          setMessage({ kind: "error", text: "That Code Is Already Being Used By Another Athlete. Ask Your Coach For A Unique Code." });
        } else if (err.code === "athlete-code/unavailable") {
          setMessage({ kind: "error", text: "We Couldn't Verify That Code. Try Again In A Moment." });
        } else if (err.code === "auth/unavailable") {
          setMessage({ kind: "error", text: "Firebase Auth Is Unavailable." });
        } else {
          setMessage({ kind: "error", text: err.message || "We Could Not Sign You In." });
        }
      } else {
        const code = (err as AuthError)?.code;
        const text = code === "auth/email-already-in-use"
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
    if (!auth) { setMessage({ kind: "error", text: "Firebase Auth Is Unavailable." }); return; }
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
          if (team && !allowedTeams.includes(team as Team)) {
            allowedTeams = [...allowedTeams, team as Team];
          }
        }
      }
    } catch (err) { console.warn("Failed to check previous team scopes", err); }
    if (allowedTeams.length === 0 && team) allowedTeams = [team as Team];
    try {
      const freshTeamScopes = await fetchCoachTeamScopes(userUid);
      if (freshTeamScopes.length > 0) allowedTeams = freshTeamScopes;
    } catch (err) { console.warn("Failed to fetch coach team scopes", err); }
    setStoredTeamScopes(allowedTeams);
    const resolvedActiveTeam = team && allowedTeams.includes(team as Team)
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

  // ── V2 JSX ─────────────────────────────────────────────────────────────────

  // field-v2 defaults to light bg; this screen is always dark-first so force with !important
  const fieldCls =
    "field-v2 !bg-v2-surface-900 !border-v2-surface-700 !text-v2-ink-100 placeholder:!text-v2-ink-600";

  return (
    <div className="min-h-screen flex flex-col bg-v2-surface-950 overflow-y-auto">
      {/* Subtle radial glow matching Welcome screen */}
      <div
        aria-hidden="true"
        className="fixed inset-0 pointer-events-none"
        style={{
          background:
            "radial-gradient(ellipse 80% 50% at 50% 0%, rgba(122,15,24,0.16) 0%, transparent 65%)",
        }}
      />

      <div className="relative z-10 flex flex-col flex-1 w-full max-w-md mx-auto px-gutter-mobile">
        {/* ── Mode Chooser ──────────────────────────────────────────── */}
        {mode === null ? (
          <div className="flex flex-col flex-1 justify-center gap-8 py-14">
            {/* Brand header */}
            <div className="text-center space-y-4">
              <div className="inline-flex items-center justify-center w-16 h-16 rounded-v2-xl bg-v2-surface-900 border border-v2-surface-700 mx-auto">
                <img src="/assets/dragon.png" alt="" className="w-11 h-11 object-contain opacity-80" />
              </div>
              <div className="space-y-1">
                <h1 className="font-v2-heading text-v2-2xl font-bold text-v2-ink-50 uppercase tracking-tight leading-none">
                  Purchase Line Strength
                </h1>
                <p className="font-v2-body text-v2-sm text-v2-ink-500">
                  Choose how you want to log in
                </p>
              </div>
            </div>

            {/* Mode buttons */}
            <div className="space-y-3">
              {/* Athlete — primary audience, accent-primary */}
              <button
                type="button"
                onClick={() => chooseSignInMode("athlete")}
                className="btn-v2-primary w-full min-h-touch-lg font-v2-heading text-v2-lg uppercase tracking-widest"
              >
                Athlete Login
              </button>

              {/* Coach — secondary, surface treatment */}
              <button
                type="button"
                onClick={() => chooseSignInMode("coach")}
                className="inline-flex items-center justify-center gap-2 w-full min-h-touch-lg rounded-v2-lg bg-v2-surface-900 text-v2-ink-200 border border-v2-surface-700 font-v2-heading text-v2-lg uppercase tracking-widest font-semibold transition-colors duration-v2-quick hover:bg-v2-surface-800 hover:text-v2-ink-50 hover:border-v2-surface-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-v2-accent-500 focus-visible:ring-offset-2 focus-visible:ring-offset-v2-surface-950"
              >
                Coach Login
              </button>
            </div>
          </div>
        ) : (
          /* ── Form View ──────────────────────────────────────────────── */
          <div className="flex flex-col flex-1 gap-5 py-8">
            {/* Top bar: back + mode badge */}
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={backToChooser}
                disabled={disabled}
                className="inline-flex items-center gap-1.5 font-v2-body text-v2-sm font-semibold text-v2-ink-400 hover:text-v2-ink-100 transition-colors duration-v2-quick disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-v2-accent-500 rounded-v2-sm px-1"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M10 12L6 8l4-4" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Back
              </button>

              <span
                className={`font-v2-body text-v2-xs font-bold uppercase tracking-widest px-3 py-1.5 rounded-v2-full border ${
                  mode === "athlete"
                    ? "bg-v2-accent-900/40 text-v2-accent-300 border-v2-accent-800/60"
                    : "bg-v2-surface-800 text-v2-ink-400 border-v2-surface-600"
                }`}
              >
                {mode === "athlete" ? "Athlete" : "Coach"}
              </span>
            </div>

            {/* Heading */}
            <div className="space-y-1">
              <h2 className="font-v2-heading text-v2-2xl font-bold text-v2-ink-50 uppercase tracking-tight leading-none">
                {mode === "athlete" ? "Let's Train" : "Welcome Back, Coach"}
              </h2>
              <p className="font-v2-body text-v2-sm text-v2-ink-500">
                {mode === "athlete"
                  ? "Enter your info to access your program"
                  : "Enter your credentials to manage your team"}
              </p>
            </div>

            {/* Status message */}
            {message && (
              <div
                className={`flex items-start gap-3 px-4 py-3 rounded-v2-lg border-l-[3px] font-v2-body text-v2-sm font-medium ${
                  message.kind === "success"
                    ? "bg-v2-success-950/60 text-v2-success-300 border-v2-success-600 ring-1 ring-v2-success-900/60"
                    : "bg-v2-danger-950/60 text-v2-danger-300 border-v2-danger-600 ring-1 ring-v2-danger-900/60"
                }`}
              >
                {message.text}
              </div>
            )}

            {/* ── Athlete Form ── */}
            {mode === "athlete" ? (
              <form className="flex flex-col gap-4 flex-1" onSubmit={handleAthleteSignIn}>
                {/* Name row */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                      First Name
                    </label>
                    <input
                      className={fieldCls}
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                      placeholder="Jordan"
                      autoComplete="given-name"
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                      Last Name
                    </label>
                    <input
                      className={fieldCls}
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                      placeholder="Taylor"
                      autoComplete="family-name"
                      disabled={disabled}
                    />
                  </div>
                </div>

                {/* Team */}
                <div className="space-y-1.5">
                  <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                    Team
                  </label>
                  <select
                    className={fieldCls}
                    value={team}
                    onChange={(e) => setTeam(e.target.value as Team | "")}
                    disabled={disabled}
                  >
                    {TEAM_OPTIONS.map((opt) => (
                      <option key={opt.label} value={opt.value} style={{ background: "#0F172A", color: "#F1F5F9" }}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Passcode */}
                <div className="space-y-1.5">
                  <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                    4-Digit Team Code
                  </label>
                  <input
                    className={`${fieldCls} font-v2-mono tracking-[0.35em] text-center text-v2-xl v2-tabular`}
                    type="tel"
                    value={passcode}
                    onChange={(e) => setPasscode(normalizePasscodeDigits(e.target.value))}
                    placeholder="· · · ·"
                    inputMode="numeric"
                    maxLength={4}
                    disabled={disabled}
                  />
                </div>

                {/* Email preview */}
                {athleteEmail && (
                  <div className="flex items-center gap-2 px-3 py-2.5 rounded-v2-md bg-v2-surface-900/50 border border-v2-surface-800">
                    <span className="font-v2-body text-v2-xs text-v2-ink-500 shrink-0">Login email:</span>
                    <span className="font-v2-mono text-v2-xs text-v2-ink-300 truncate">{athleteEmail}</span>
                  </div>
                )}

                <div className="mt-auto pt-2">
                  <button
                    type="submit"
                    className="btn-v2-primary w-full min-h-touch-lg font-v2-heading text-v2-lg uppercase tracking-widest"
                    disabled={disabled}
                  >
                    {submitting ? "Signing In…" : "Sign In"}
                  </button>
                </div>
              </form>
            ) : (
              /* ── Coach Form ── */
              <form className="flex flex-col gap-4 flex-1" onSubmit={handleCoachSignIn}>
                {/* Name row */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                      First Name
                    </label>
                    <input
                      className={fieldCls}
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                      placeholder="Jordan"
                      autoComplete="given-name"
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="font-v2-body text-v2-ink-400 text-v2-xs uppercase tracking-wider font-semibold block">
                      Last Name
                    </label>
                    <input
                      className={fieldCls}
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                      placeholder="Taylor"
                      autoComplete="family-name"
                      disabled={disabled}
                    />
                  </div>
                </div>

                {/* Team */}
                <div className="space-y-1.5">
                  <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                    Team
                  </label>
                  <select
                    className={fieldCls}
                    value={team}
                    onChange={(e) => setTeam(e.target.value as Team | "")}
                    disabled={disabled}
                  >
                    {TEAM_OPTIONS.map((opt) => (
                      <option key={opt.label} value={opt.value} style={{ background: "#0F172A", color: "#F1F5F9" }}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Coach passcode */}
                <div className="space-y-1.5">
                  <label className="font-v2-body text-v2-xs text-v2-ink-400 uppercase tracking-wider font-semibold block">
                    Coach Passcode
                  </label>
                  <input
                    className={`${fieldCls} font-v2-mono tracking-[0.25em] text-center text-v2-xl`}
                    value={passcode}
                    onChange={(e) => setPasscode(normalizeCoachPasscode(e.target.value))}
                    placeholder="FIREUP"
                    maxLength={32}
                    disabled={disabled}
                  />
                  <p className="font-v2-body text-v2-xs text-v2-ink-600 text-center">
                    Ask your program admin for the coach passcode
                  </p>
                </div>

                {/* Email preview */}
                {coachEmail && (
                  <div className="flex items-center gap-2 px-3 py-2.5 rounded-v2-md bg-v2-surface-900/50 border border-v2-surface-800">
                    <span className="font-v2-body text-v2-xs text-v2-ink-500 shrink-0">Coach email:</span>
                    <span className="font-v2-mono text-v2-xs text-v2-ink-300 truncate">{coachEmail}</span>
                  </div>
                )}

                <div className="mt-auto pt-2" style={{ paddingBottom: "max(2rem, env(safe-area-inset-bottom, 2rem))" }}>
                  <button
                    type="submit"
                    className="btn-v2-primary w-full min-h-touch-lg font-v2-heading text-v2-lg uppercase tracking-widest"
                    disabled={disabled}
                  >
                    {submitting ? "Signing In…" : "Sign In as Coach"}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
