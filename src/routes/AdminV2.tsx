import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  getCurrentRoles,
  hasFirebase,
  isAdmin,
  isCoach,
  subscribeToRoleChanges,
  getAccessHistory,
  clearAccessHistory,
  formatTeamLabel,
  getStaffCodesStatus,
  updateStaffCodes,
  viewCoachCode,
  type AccessHistory,
  type StaffCodeSlotStatus,
  type StaffCodesStatus,
} from "../lib/db";
import { useAuth } from "../lib/auth";
import { ConfirmModal } from "../components/ConfirmModal";

const validateStaffCodeDraft = (label: string, value: string): string | null => {
  const code = value.trim().toUpperCase();
  if (code.length < 6) return `${label} must be at least 6 characters.`;
  if (code.length > 32) return `${label} must be 32 characters or fewer.`;
  if (!/[A-Z]/.test(code) || !/[0-9]/.test(code)) {
    return `${label} must include both letters and numbers.`;
  }
  if (/^(.)\1*$/.test(code)) {
    return `${label} cannot be one repeated character.`;
  }
  return null;
};

const formatCodeStatusLine = (slot: StaffCodeSlotStatus): string => {
  if (slot.source === "custom" && slot.updatedAtMs) {
    const date = new Date(slot.updatedAtMs).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    return slot.updatedByName
      ? `Updated ${date} by ${slot.updatedByName}`
      : `Updated ${date}`;
  }
  return slot.configured ? "Using the code set at deploy" : "Not configured yet";
};

const SectionCard: React.FC<{
  eyebrow: string;
  title?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}> = ({ eyebrow, title, action, children }) => (
  <section className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 shadow-v2-elev-1">
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-v2-surface-800 px-5 py-4">
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <div className="h-px w-5 bg-v2-warn-600" />
          <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-warn-300">
            {eyebrow}
          </span>
        </div>
        {title && (
          <h3 className="font-v2-heading text-lg uppercase tracking-tight text-v2-ink-50">
            {title}
          </h3>
        )}
      </div>
      {action}
    </header>
    <div className="px-5 py-4 font-v2-body text-sm text-v2-ink-300">
      {children}
    </div>
  </section>
);

export default function AdminV2() {
  const configured = hasFirebase();
  const { user } = useAuth();
  const [clearHistoryConfirm, setClearHistoryConfirm] = useState(false);

  const uid = user?.uid ?? "unknown";
  const [roles, setRoles] = useState<string[]>([]);
  const [coach, setCoach] = useState(false);
  const [admin, setAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [accessHistory, setAccessHistory] = useState<AccessHistory[]>([]);
  const [codesStatus, setCodesStatus] = useState<StaffCodesStatus | null>(null);
  const [codesStatusLoading, setCodesStatusLoading] = useState(false);
  const [codesStatusError, setCodesStatusError] = useState<string | null>(null);
  const [revealedCoachCode, setRevealedCoachCode] = useState<string | null>(null);
  const [viewingCoachCode, setViewingCoachCode] = useState(false);
  const [coachViewError, setCoachViewError] = useState<string | null>(null);
  const [coachCodeDraft, setCoachCodeDraft] = useState("");
  const [coachCodeConfirm, setCoachCodeConfirm] = useState("");
  const [adminCodeDraft, setAdminCodeDraft] = useState("");
  const [adminCodeConfirm, setAdminCodeConfirm] = useState("");
  const [showCodes, setShowCodes] = useState(false);
  const [savingRole, setSavingRole] = useState<"coach" | "admin" | null>(null);
  const [pendingCodeUpdate, setPendingCodeUpdate] = useState<"coach" | "admin" | null>(null);
  const [coachNotice, setCoachNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [adminNotice, setAdminNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    if (!user) {
      setRoles([]);
      setCoach(false);
      setAdmin(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    (async () => {
      try {
        const [roleList, coachFlag, adminFlag] = await Promise.all([
          getCurrentRoles(),
          isCoach(),
          isAdmin(),
        ]);
        if (!active) return;
        setRoles(roleList);
        setCoach(coachFlag);
        setAdmin(adminFlag);
      } catch (err) {
        if (!active) return;
        console.warn("Failed to load role details", err);
        setRoles([]);
        setCoach(false);
        setAdmin(false);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [user]);

  useEffect(() => {
    const unsubscribe = subscribeToRoleChanges((nextRoles) => {
      setRoles(nextRoles);
      const adminFlag = nextRoles.includes("admin");
      setAdmin(adminFlag);
      setCoach(adminFlag || nextRoles.includes("coach"));
    });
    return unsubscribe;
  }, []);

  // Load access history
  useEffect(() => {
    let active = true;
    if (!user) {
      setAccessHistory([]);
      return;
    }

    (async () => {
      try {
        const history = await getAccessHistory();
        if (active) setAccessHistory(history);
      } catch (err) {
        console.warn("Failed to load access history", err);
        if (active) setAccessHistory([]);
      }
    })();

    return () => {
      active = false;
    };
  }, [user]);

  useEffect(() => {
    let active = true;
    if (!user || !admin) {
      setCodesStatus(null);
      setCodesStatusError(null);
      setCodesStatusLoading(false);
      return;
    }
    setCodesStatusLoading(true);
    setCodesStatusError(null);
    getStaffCodesStatus()
      .then((status) => {
        if (active) setCodesStatus(status);
      })
      .catch((err: unknown) => {
        if (!active) return;
        console.warn("Failed to load sign-in code status", err);
        setCodesStatus(null);
        setCodesStatusError(
          err instanceof Error && err.message
            ? err.message
            : "Could Not Reach Sign-In Code Settings. Try Again In A Moment."
        );
      })
      .finally(() => {
        if (active) setCodesStatusLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user, admin]);

  // The code stays on screen for a minute at most, and only in memory.
  useEffect(() => {
    if (!revealedCoachCode) return;
    const timer = window.setTimeout(() => setRevealedCoachCode(null), 60_000);
    return () => window.clearTimeout(timer);
  }, [revealedCoachCode]);

  useEffect(() => {
    if (!admin) setRevealedCoachCode(null);
  }, [admin]);

  useEffect(() => {
    if (!revealedCoachCode) return;
    const hideWhenAway = () => {
      if (document.visibilityState === "hidden") setRevealedCoachCode(null);
    };
    document.addEventListener("visibilitychange", hideWhenAway);
    return () => document.removeEventListener("visibilitychange", hideWhenAway);
  }, [revealedCoachCode]);

  const handleViewCoachCode = async () => {
    setViewingCoachCode(true);
    setCoachViewError(null);
    try {
      const result = await viewCoachCode();
      setRevealedCoachCode(result.coachCode);
      setCodesStatus(result.status);
      setCodesStatusError(null);
    } catch (err) {
      setRevealedCoachCode(null);
      setCoachViewError(
        err instanceof Error && err.message ? err.message : "Could Not Show The Coach Code."
      );
    } finally {
      setViewingCoachCode(false);
    }
  };

  const trimmedCoachCode = coachCodeDraft.trim();
  const trimmedAdminCode = adminCodeDraft.trim();

  const coachDraftError = (() => {
    if (!trimmedCoachCode) return null;
    const err = validateStaffCodeDraft("Coach code", trimmedCoachCode);
    if (err) return err;
    if (trimmedCoachCode.toUpperCase() !== coachCodeConfirm.trim().toUpperCase()) {
      return "Coach code confirmation does not match.";
    }
    return null;
  })();

  const adminDraftError = (() => {
    if (!trimmedAdminCode) return null;
    const err = validateStaffCodeDraft("Admin code", trimmedAdminCode);
    if (err) return err;
    if (trimmedAdminCode.toUpperCase() !== adminCodeConfirm.trim().toUpperCase()) {
      return "Admin code confirmation does not match.";
    }
    return null;
  })();

  const canSaveCoachCode = savingRole === null && Boolean(trimmedCoachCode) && !coachDraftError;
  const canSaveAdminCode = savingRole === null && Boolean(trimmedAdminCode) && !adminDraftError;

  const handleSaveCode = async (target: "coach" | "admin") => {
    if (savingRole !== null) return;
    const value = target === "coach" ? trimmedCoachCode : trimmedAdminCode;
    if (!value) return;
    setSavingRole(target);
    if (target === "coach") setCoachNotice(null);
    else setAdminNotice(null);
    try {
      const result = await updateStaffCodes(
        target === "coach" ? { coachCode: value } : { adminCode: value }
      );
      setCodesStatus(result.status);
      setCodesStatusError(null);
      if (target === "coach") {
        setRevealedCoachCode(null);
        setCoachViewError(null);
        setCoachCodeDraft("");
        setCoachCodeConfirm("");
        setCoachNotice({
          kind: "success",
          text: "Coach code updated. New coach sign-ins will require this code right away.",
        });
      } else {
        setAdminCodeDraft("");
        setAdminCodeConfirm("");
        setAdminNotice({
          kind: "success",
          text: "Admin code updated. New admin sign-ins will require this code right away.",
        });
      }
    } catch (err: any) {
      const notice = {
        kind: "error" as const,
        text: err?.message ?? `Could not update the ${target} code. Try again.`,
      };
      if (target === "coach") setCoachNotice(notice);
      else setAdminNotice(notice);
    } finally {
      setSavingRole(null);
    }
  };

  return (
    <div className="min-h-screen bg-v2-surface-950">
      <ConfirmModal
        isOpen={clearHistoryConfirm}
        title="Clear Access History"
        message={`Clear all ${accessHistory.length} access history entries? This cannot be undone.`}
        confirmLabel="Clear All"
        onConfirm={async () => {
          setClearHistoryConfirm(false);
          await clearAccessHistory();
          setAccessHistory([]);
        }}
        onCancel={() => setClearHistoryConfirm(false)}
        variant="danger"
      />
      <ConfirmModal
        isOpen={pendingCodeUpdate !== null}
        title={pendingCodeUpdate === "coach" ? "Update Coach Code?" : "Update Admin Code?"}
        message={
          pendingCodeUpdate === "coach"
            ? "Save the new Coach code? New coach sign-ins will require it immediately. The Admin code will stay unchanged, and anyone already signed in stays signed in."
            : "Save the new Admin code? New admin sign-ins will require it immediately. The Coach code will stay unchanged, and anyone already signed in stays signed in."
        }
        confirmLabel={pendingCodeUpdate === "coach" ? "Update Coach Code" : "Update Admin Code"}
        onConfirm={() => {
          if (pendingCodeUpdate) void handleSaveCode(pendingCodeUpdate);
        }}
        onCancel={() => setPendingCodeUpdate(null)}
        variant="warning"
      />

      <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {/* Page header */}
        <header className="space-y-3 border-b border-v2-surface-800 pb-6">
          <div className="flex items-center gap-3">
            <div className="h-px w-5 bg-v2-warn-600" />
            <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-warn-300">
              Staff access
            </span>
          </div>
          <h1 className="font-v2-heading text-3xl uppercase tracking-tight text-v2-ink-50">
            Team Admin
          </h1>
          <p className="font-v2-body text-sm text-v2-ink-300">
            Review your roles, recent sign-ins and staff access codes.
          </p>
        </header>

        {!configured && (
          <div className="rounded-v2-md border border-v2-danger-600/60 bg-v2-danger-600/10 px-5 py-4 font-v2-body text-sm text-v2-ink-50 shadow-v2-elev-1">
            <div className="flex items-center gap-3">
              <div className="h-px w-5 bg-v2-danger-600" />
              <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-ink-50">
                Configuration Error
              </span>
            </div>
            <p className="mt-2">
              Firebase isn't configured. Set env vars or window.__FBCONFIG__ and reload.
            </p>
          </div>
        )}

        {/* Identity */}
        <SectionCard eyebrow="Identity" title="Signed-In User">
          <div className="flex flex-col gap-1">
            <span className="font-v2-heading text-[10px] uppercase tracking-[0.22em] text-v2-ink-500">
              UID
            </span>
            <code className="break-all font-v2-mono tabular-nums text-sm text-v2-ink-50">
              {uid}
            </code>
          </div>
        </SectionCard>

        {/* Roles */}
        <SectionCard eyebrow="Access" title="Current Roles">
          {loading ? (
            <div className="flex items-center gap-3 text-v2-ink-500">
              <div className="h-px w-5 bg-v2-warn-600" />
              <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em]">
                Loading
              </span>
            </div>
          ) : roles.length ? (
            <ul className="space-y-2">
              {roles.map((role) => (
                <li
                  key={role}
                  className="flex items-center gap-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 px-3 py-2"
                >
                  <div className="h-1.5 w-1.5 rounded-full bg-v2-warn-600" />
                  <span className="font-v2-mono text-sm text-v2-ink-50">{role}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-v2-ink-500">No roles assigned yet.</div>
          )}
          <p className="mt-4 border-t border-v2-surface-800 pt-4 text-xs text-v2-ink-500">
            Coaches automatically get the{" "}
            <code className="font-v2-mono text-v2-ink-300">coach</code> role when they sign in
            with the shared passcode. Admins have both{" "}
            <code className="font-v2-mono text-v2-ink-300">admin</code> and{" "}
            <code className="font-v2-mono text-v2-ink-300">coach</code>.
          </p>
        </SectionCard>

        {/* Access history */}
        <SectionCard
          eyebrow="Audit Log"
          title="Access History"
          action={
            accessHistory.length > 0 && (
              <button
                onClick={() => setClearHistoryConfirm(true)}
                className="min-h-touch rounded-v2-sm border border-v2-danger-600/60 bg-v2-danger-600/10 px-3 py-1.5 font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-50 transition duration-v2-quick hover:bg-v2-danger-600 hover:text-v2-ink-50 focus:outline-none focus:ring-2 focus:ring-v2-warn-500 focus:ring-offset-2 focus:ring-offset-v2-surface-950"
              >
                Clear History
              </button>
            )
          }
        >
          <div className="space-y-3">
            {accessHistory.map((entry) => (
              <div
                key={entry.code}
                className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 p-4"
              >
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-3">
                    <div className="h-px w-4 bg-v2-warn-600" />
                    <span className="font-v2-heading text-xs uppercase tracking-[0.18em] text-v2-ink-50">
                      {entry.roles?.includes("admin") ? "Admin Access" : "Coach Access"}
                    </span>
                  </div>
                  <span className="font-v2-mono tabular-nums text-xs text-v2-ink-500">
                    Last used:{" "}
                    {new Date(entry.lastUsed.toMillis()).toLocaleDateString()}
                  </span>
                </div>
                <div className="mt-2 font-v2-body text-xs text-v2-ink-300">
                  <span className="font-v2-heading uppercase tracking-[0.18em] text-v2-ink-500">
                    Roles:
                  </span>{" "}
                  <span className="font-v2-mono">{entry.roles.join(", ")}</span>
                </div>
                {entry.teamScopes.length > 0 && (
                  <div className="mt-1 font-v2-body text-xs text-v2-ink-300">
                    <span className="font-v2-heading uppercase tracking-[0.18em] text-v2-ink-500">
                      Team Scopes:
                    </span>{" "}
                    <span className="font-v2-mono">
                      {entry.teamScopes.map((team) => formatTeamLabel(team)).join(", ")}
                    </span>
                  </div>
                )}
              </div>
            ))}
            {!accessHistory.length && (
              <div className="text-v2-ink-500">No access history found.</div>
            )}
          </div>
        </SectionCard>

        {admin && (
          <SectionCard
            eyebrow="Security"
            title="Coach & Admin Sign-In Codes"
            action={
              <button
                type="button"
                onClick={() => setShowCodes((value) => !value)}
                aria-pressed={showCodes}
                title="Shows or hides the new codes you type below. Current codes are never shown."
                className="min-h-touch rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-3 py-1.5 font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-200 transition duration-v2-quick hover:bg-v2-surface-800"
              >
                {showCodes ? "Hide Typing" : "Show Typing"}
              </button>
            }
          >
            <div className="space-y-5">
              <p className="text-xs text-v2-ink-400">
                Change the Coach code or the Admin code independently from any admin login. Codes
                are not case sensitive, must be 6–32 characters with both letters and numbers, and
                cannot match each other.
              </p>
              <p className="text-xs text-v2-ink-400">
                Use View Current Code to look up the Coach code (each look is recorded). The Admin
                code is never shown: if it is lost, another admin can set a new one. Coaches who are
                already signed in stay signed in when a code changes.
              </p>
              {codesStatusError && (
                <div className="rounded-v2-sm border border-v2-danger-600/60 bg-v2-danger-600/10 px-3.5 py-2.5 text-xs text-v2-danger-300">
                  Could not load code status: {codesStatusError}
                </div>
              )}

              {/* Coach Code form */}
              <form
                className="space-y-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (canSaveCoachCode) setPendingCodeUpdate("coach");
                }}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="font-v2-heading text-xs uppercase tracking-[0.18em] text-v2-ink-50">
                    Coach Code
                  </div>
                  <div className="text-xs text-v2-ink-400">
                    {codesStatusLoading
                      ? "Checking status…"
                      : codesStatus
                      ? formatCodeStatusLine(codesStatus.coach)
                      : codesStatusError
                      ? "Status unavailable"
                      : "Server-managed"}
                  </div>
                </div>
                <div className="space-y-2 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {revealedCoachCode ? (
                      <span
                        className="font-v2-mono text-lg tracking-[0.2em] text-v2-ink-50"
                        aria-label="Current coach code"
                      >
                        {revealedCoachCode}
                      </span>
                    ) : (
                      <span className="text-xs text-v2-ink-400">
                        {codesStatus?.coach.viewable === false
                          ? "This code was set before it could be viewed. Set a new Coach code below to make it viewable."
                          : "Current Coach code is hidden."}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (revealedCoachCode) {
                          setRevealedCoachCode(null);
                        } else {
                          void handleViewCoachCode();
                        }
                      }}
                      disabled={viewingCoachCode || (!revealedCoachCode && codesStatus?.coach.viewable === false)}
                      className="min-h-touch rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-3 py-1.5 font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-200 transition duration-v2-quick hover:bg-v2-surface-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {viewingCoachCode
                        ? "Loading…"
                        : revealedCoachCode
                        ? "Hide Code"
                        : "View Current Code"}
                    </button>
                  </div>
                  {codesStatus?.coach.viewedAtMs ? (
                    <p className="text-[11px] text-v2-ink-500">
                      Last viewed{" "}
                      {new Date(codesStatus.coach.viewedAtMs).toLocaleString(undefined, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                      {codesStatus.coach.viewedByName ? ` by ${codesStatus.coach.viewedByName}` : ""}
                    </p>
                  ) : null}
                  {coachViewError && <p className="text-xs text-v2-danger-300">{coachViewError}</p>}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1">
                    <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                      New Coach Code
                    </span>
                    <input
                      type={showCodes ? "text" : "password"}
                      value={coachCodeDraft}
                      onChange={(e) => {
                        setCoachCodeDraft(e.target.value);
                        setCoachNotice(null);
                      }}
                      placeholder="Enter new coach code"
                      maxLength={32}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={savingRole !== null}
                      className="field-v2"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                      Confirm Coach Code
                    </span>
                    <input
                      type={showCodes ? "text" : "password"}
                      value={coachCodeConfirm}
                      onChange={(e) => {
                        setCoachCodeConfirm(e.target.value);
                        setCoachNotice(null);
                      }}
                      placeholder="Retype new coach code"
                      maxLength={32}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={savingRole !== null || !trimmedCoachCode}
                      className="field-v2 disabled:opacity-50"
                    />
                  </label>
                </div>
                {coachDraftError && <p className="text-xs text-v2-warn-300">{coachDraftError}</p>}
                {coachNotice && (
                  <div
                    className={`rounded-v2-sm border px-3.5 py-2.5 text-xs ${
                      coachNotice.kind === "success"
                        ? "border-v2-success-600/60 bg-v2-success-600/10 text-v2-success-300"
                        : "border-v2-danger-600/60 bg-v2-danger-600/10 text-v2-danger-300"
                    }`}
                  >
                    {coachNotice.text}
                  </div>
                )}
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={!canSaveCoachCode}
                    className="btn-v2-primary disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {savingRole === "coach" ? "Updating…" : "Update Coach Code"}
                  </button>
                </div>
              </form>

              {/* Admin Code form */}
              <form
                className="space-y-3 rounded-v2-sm border border-v2-surface-800 bg-v2-surface-950 p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (canSaveAdminCode) setPendingCodeUpdate("admin");
                }}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="font-v2-heading text-xs uppercase tracking-[0.18em] text-v2-ink-50">
                    Admin Code
                  </div>
                  <div className="text-xs text-v2-ink-400">
                    {codesStatusLoading
                      ? "Checking status…"
                      : codesStatus
                      ? formatCodeStatusLine(codesStatus.admin)
                      : codesStatusError
                      ? "Status unavailable"
                      : "Server-managed"}
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1">
                    <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                      New Admin Code
                    </span>
                    <input
                      type={showCodes ? "text" : "password"}
                      value={adminCodeDraft}
                      onChange={(e) => {
                        setAdminCodeDraft(e.target.value);
                        setAdminNotice(null);
                      }}
                      placeholder="Enter new admin code"
                      maxLength={32}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={savingRole !== null}
                      className="field-v2"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-400">
                      Confirm Admin Code
                    </span>
                    <input
                      type={showCodes ? "text" : "password"}
                      value={adminCodeConfirm}
                      onChange={(e) => {
                        setAdminCodeConfirm(e.target.value);
                        setAdminNotice(null);
                      }}
                      placeholder="Retype new admin code"
                      maxLength={32}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={savingRole !== null || !trimmedAdminCode}
                      className="field-v2 disabled:opacity-50"
                    />
                  </label>
                </div>
                {adminDraftError && <p className="text-xs text-v2-warn-300">{adminDraftError}</p>}
                {adminNotice && (
                  <div
                    className={`rounded-v2-sm border px-3.5 py-2.5 text-xs ${
                      adminNotice.kind === "success"
                        ? "border-v2-success-600/60 bg-v2-success-600/10 text-v2-success-300"
                        : "border-v2-danger-600/60 bg-v2-danger-600/10 text-v2-danger-300"
                    }`}
                  >
                    {adminNotice.text}
                  </div>
                )}
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={!canSaveAdminCode}
                    className="btn-v2-primary disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {savingRole === "admin" ? "Updating…" : "Update Admin Code"}
                  </button>
                </div>
              </form>
            </div>
          </SectionCard>
        )}

        {admin && (
          <SectionCard eyebrow="Seasons" title="Start a New Season">
            <p>
              Save last season's attendance, start a fresh sheet and hide athletes who graduated
              or left. Training maxes and lifts are kept.
            </p>
            <Link
              to="/season"
              className="mt-4 inline-flex min-h-touch items-center rounded-v2-sm border border-v2-warn-600/60 bg-v2-warn-600/10 px-3 py-1.5 font-v2-heading text-[11px] uppercase tracking-[0.18em] text-v2-ink-50 transition duration-v2-quick hover:bg-v2-warn-600 focus:outline-none focus:ring-2 focus:ring-v2-warn-500 focus:ring-offset-2 focus:ring-offset-v2-surface-950"
            >
              Open Seasons
            </Link>
          </SectionCard>
        )}

        {/* Status callout */}
        {admin ? (
          <div className="rounded-v2-md border border-v2-warn-600/60 bg-v2-warn-600/10 p-5 shadow-v2-elev-1">
            <div className="flex items-center gap-3">
              <div className="h-px w-5 bg-v2-warn-600" />
              <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-warn-300">
                Admin Rights Granted
              </span>
            </div>
            <p className="mt-3 font-v2-body text-sm text-v2-ink-300">
              You have admin rights. To give another adult admin access, share the Admin sign-in
              code and have them sign in on the Coach tab — or update the codes above any time.
            </p>
          </div>
        ) : coach ? (
          <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 p-5 shadow-v2-elev-1">
            <div className="flex items-center gap-3">
              <div className="h-px w-5 bg-v2-warn-600" />
              <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-warn-300">
                Coach Access
              </span>
            </div>
            <p className="mt-3 font-v2-body text-sm text-v2-ink-300">
              You have coach access. Reach out to an admin if you need higher privileges.
            </p>
          </div>
        ) : (
          <div className="rounded-v2-md border border-v2-surface-800 bg-v2-surface-900 p-5 shadow-v2-elev-1">
            <div className="flex items-center gap-3">
              <div className="h-px w-5 bg-v2-warn-600" />
              <span className="font-v2-heading text-[11px] uppercase tracking-[0.22em] text-v2-warn-300">
                Athlete Mode
              </span>
            </div>
            <p className="mt-3 font-v2-body text-sm text-v2-ink-300">
              You're currently in athlete mode. Have an admin share the coach passcode so you
              can log in via the coach tab.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
