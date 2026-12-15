import {
  AuthError,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  type UserCredential,
} from "firebase/auth";
import { getFunctions, httpsCallable } from "firebase/functions";
import {
  addDoc,
  collection,
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  deleteDoc,
  deleteField,
  updateDoc,
  where,
  writeBatch,
  onSnapshot,
  type DocumentReference,
  type DocumentSnapshot,
  type QuerySnapshot,
  type Firestore,
  type Timestamp,
} from "firebase/firestore";
import { getSecondaryAuth, type FirebaseHandles } from "../firebase";
import { saveProfile as saveProfileLocal } from "../storage";
import { ATTENDANCE_CHECKINS_COLLECTION } from "./attendance";
import { createReadCache } from "./readCache";
import {
  AUTH_DELETE_QUEUE_COLLECTION,
  fb,
  LOCAL_UID,
  resolveHandles,
  toMillis,
} from "./client";
import {
  defaultEquipment,
  normalizeEquipment,
  type BarOption,
  type EquipmentSettings,
} from "./equipment";
import {
  DEFAULT_TEAM_SCOPE,
  formatTeamLabel,
  getStoredTeamScopes,
  getStoredTeamSelection,
  getTeamDefinition,
  getTeamGroupIds,
  normalizeTeam,
  resolveTeamScopes,
  setStoredTeamScopes,
  setStoredTeamSelection,
  TEAM_DEFINITIONS,
  type Team,
  type Unit,
} from "./teams";

export async function fetchCoachTeamScopes(uid?: string | null): Promise<Team[]> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  const database = handles?.db;
  const resolvedUid = uid ?? auth?.currentUser?.uid ?? null;
  if (!database || !resolvedUid) return [];
  try {
    const snap = await getDoc(roleRef(database, resolvedUid));
    if (!snap.exists()) return [];
    const data = snap.data() as any;
    if (!Array.isArray(data?.teamScopes)) return [];
    return data.teamScopes
      .map((value: unknown) => normalizeTeam(value) ?? null)
      .filter((value: Team | null): value is Team => Boolean(value));
  } catch {
    return [];
  }
}

type AccessCodeHistory = {
  roles: string[];
  teamScopes: Team[];
  teamAnchor: string | null;
  lastUsed: Timestamp;
};

export type RolesDocument = {
  roles?: string[];
  teamScopes?: Team[];
  teamAnchor?: string | null;
  accessHistory?: Record<string, AccessCodeHistory>;
};

export async function updateCoachTeamScope(team: Team | "", accessCode?: string): Promise<void> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  const database = handles?.db;
  const uid = auth?.currentUser?.uid;
  if (!database || !uid) return;
  
  const normalized = team ? normalizeTeam(team) : null;
  const ref = roleRef(database, uid);
  const snap = await getDoc(ref);
  const existing = snap.exists() ? (snap.data() as RolesDocument) : null;
  const currentScopes = sanitizeTeamScopeArray(existing?.teamScopes);

  let nextScopes = currentScopes;
  if (normalized && !nextScopes.includes(normalized)) {
    nextScopes = [...nextScopes, normalized];
  }
  if (!nextScopes.length && normalized) {
    nextScopes = [normalized];
  }
  // If still no scopes, set defaults
  if (!nextScopes.length) {
    nextScopes = ["football-varsity", "football-junior-high"];
  }

  const teamAnchor = normalized ?? existing?.teamAnchor ?? null;
  const payload: Record<string, unknown> = {
    teamAnchor,
    updatedAt: serverTimestamp(),
  };

  // Always include teamScopes since we now have defaults
  payload.teamScopes = nextScopes;

  if (accessCode) {
    const currentRoles = await fetchRoles();
    const accessHistory = existing?.accessHistory || {};
    payload.accessHistory = {
      ...accessHistory,
      [accessCode]: {
        roles: currentRoles,
        teamScopes: normalized ? [normalized] : nextScopes,
        teamAnchor: normalized,
        lastUsed: serverTimestamp()
      }
    };
  }

  await setDoc(ref, payload, { merge: true });
}

export type LiftMap = {
  bench?: number;
  squat?: number;
  deadlift?: number;
};

export type LiftKey = keyof LiftMap;

export type LiftWeekMap = Partial<Record<LiftKey, 1 | 2 | 3>>;
export type LiftCycleMap = Partial<Record<LiftKey, number>>;

export type TeamTrainingState = {
  tm?: LiftMap;
  oneRm?: LiftMap;
  liftWeeks?: LiftWeekMap;
  liftCycles?: LiftCycleMap;
  currentWeek?: 1 | 2 | 3;
  currentCycle?: number;
};

// Why an athlete is no longer on a team's roster. Set when a season is started
// (or by a coach from the roster) and never by the athlete's own saves.
//   graduated / left: hidden from that team's roster, sheets and counts.
//   movedUp: now on team `to` (junior high to varsity); everything the athlete
//            did on the old team shows under `to`.
export type InactiveTeamReason = "graduated" | "left" | "movedUp";
export type InactiveTeamInfo = {
  reason: InactiveTeamReason;
  to?: Team;
  seasonId?: string;
  rolloverId?: string;
  at?: number;
  by?: string;
};
export type InactiveTeamMap = Partial<Record<Team, InactiveTeamInfo>>;

export type Profile = {
  uid: string;
  firstName: string;
  lastName: string;
  unit: Unit;
  // Read-only here: saveProfile never writes it. See setAthleteTeamInactive.
  inactiveTeams?: InactiveTeamMap;
  createdAt?: number;
  updatedAt?: number;
  updatedBy?: string | null;
  height?: number;
  weight?: number;
  graduationYear?: number;
  team?: Team;
  teamScopes?: Team[];
  teamAnchor?: Team;
  teamData?: Partial<Record<Team, TeamTrainingState>>;
  liftWeeks?: LiftWeekMap;
  liftCycles?: LiftCycleMap;
  tm?: LiftMap;
  oneRm?: LiftMap;
  accessCode?: string | null;
  equipment?: EquipmentSettings;
  currentWeek?: 1 | 2 | 3;
  currentCycle?: number;
  sessionMode?: "simple" | "full";
  outlineViewMode?: "simple" | "full";
  // Athletic combine metrics
  dash40?: number;
  benchRepsWeight?: number;
  benchReps?: number;
  broadJumpFt?: number;
  broadJumpIn?: number;
  verticalJump?: number;
  threeCone?: number;
  shuttle?: number;
};

// Personal details a coach or athlete types in once (Profile page, Roster).
// Code that rebuilds a profile from scratch, such as sign-in, must carry these
// over; saveProfile leaves any of them it is not handed untouched.
export const PROFILE_DETAIL_KEYS = [
  "height",
  "weight",
  "graduationYear",
  "dash40",
  "benchRepsWeight",
  "benchReps",
  "broadJumpFt",
  "broadJumpIn",
  "verticalJump",
  "threeCone",
  "shuttle",
] as const;

export type ProfileDetails = Pick<Profile, (typeof PROFILE_DETAIL_KEYS)[number]>;

export function carryProfileDetails(existing: Profile | null | undefined): ProfileDetails {
  const details: ProfileDetails = {};
  if (!existing) return details;
  PROFILE_DETAIL_KEYS.forEach((key) => {
    const value = existing[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      details[key] = value;
    }
  });
  return details;
}


const normalizeWeek = (value: unknown): 1 | 2 | 3 | undefined => {
  const parsed = Number(value);
  if (parsed === 1 || parsed === 2 || parsed === 3) return parsed;
  return undefined;
};

const normalizeCycle = (value: unknown): number | undefined => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  const rounded = Math.floor(parsed);
  return rounded >= 1 ? rounded : undefined;
};

const normalizeScalar = (
  value: unknown,
  options: { min?: number; max?: number; integer?: boolean } = {}
): number | undefined => {
  // Number(null) and Number("") are 0, which would turn an empty box into a zero.
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  const normalized = options.integer ? Math.floor(parsed) : parsed;
  if (typeof options.min === "number" && normalized < options.min) return undefined;
  if (typeof options.max === "number" && normalized > options.max) return undefined;
  return normalized;
};

const normalizeHeight = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 1, max: 999 });

const normalizeWeight = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 1, max: 2000 });

const normalizeGraduationYear = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 1900, max: 2100, integer: true });

const normalizeDash40 = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 30 });

const normalizeBenchRepsWeight = (value: unknown): number | undefined => {
  const n = Number(value);
  if (n === 135 || n === 185 || n === 225) return n;
  return undefined;
};

const normalizeBenchReps = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 200, integer: true });

const normalizeBroadJumpFt = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 50, integer: true });

const normalizeBroadJumpIn = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 11, integer: true });

const normalizeVerticalJump = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 80 });

const normalizeThreeCone = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 60 });

const normalizeShuttle = (value: unknown): number | undefined =>
  normalizeScalar(value, { min: 0, max: 60 });

const LIFT_KEYS: LiftKey[] = ["bench", "squat", "deadlift"];

const normalizeLiftMap = (value: unknown): LiftMap => {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const next: LiftMap = {};
  LIFT_KEYS.forEach((lift) => {
    const raw = Number(source[lift]);
    if (Number.isFinite(raw)) {
      next[lift] = raw;
    }
  });
  return next;
};

const normalizeLiftWeekMap = (value: unknown): LiftWeekMap => {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const next: LiftWeekMap = {};
  LIFT_KEYS.forEach((lift) => {
    const week = normalizeWeek(source[lift]);
    if (week) {
      next[lift] = week;
    }
  });
  return next;
};

const normalizeLiftCycleMap = (value: unknown): LiftCycleMap => {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const next: LiftCycleMap = {};
  LIFT_KEYS.forEach((lift) => {
    const cycle = normalizeCycle(source[lift]);
    if (cycle) {
      next[lift] = cycle;
    }
  });
  return next;
};

const normalizeTeamTrainingState = (value: unknown): TeamTrainingState => {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const tm = normalizeLiftMap(source.tm);
  const oneRm = normalizeLiftMap(source.oneRm);
  const liftWeeks = normalizeLiftWeekMap(source.liftWeeks);
  const liftCycles = normalizeLiftCycleMap(source.liftCycles);
  const currentWeek = normalizeWeek(source.currentWeek);
  const currentCycle = normalizeCycle(source.currentCycle);
  const state: TeamTrainingState = {};
  if (Object.keys(tm).length) state.tm = tm;
  if (Object.keys(oneRm).length) state.oneRm = oneRm;
  if (Object.keys(liftWeeks).length) state.liftWeeks = liftWeeks;
  if (Object.keys(liftCycles).length) state.liftCycles = liftCycles;
  if (currentWeek) state.currentWeek = currentWeek;
  if (currentCycle) state.currentCycle = currentCycle;
  return state;
};

const normalizeTeamTrainingMap = (
  value: unknown
): Partial<Record<Team, TeamTrainingState>> => {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const next: Partial<Record<Team, TeamTrainingState>> = {};
  Object.entries(source).forEach(([key, entry]) => {
    const team = normalizeTeam(key);
    if (!team) return;
    const normalized = normalizeTeamTrainingState(entry);
    if (Object.keys(normalized).length === 0) return;
    next[team] = normalized;
  });
  return next;
};

const mergeTeamScopes = (...inputs: Array<Team | Team[] | undefined>): Team[] => {
  const merged: Team[] = [];
  inputs.forEach((value) => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach((entry) => {
        if (entry && !merged.includes(entry)) merged.push(entry);
      });
      return;
    }
    if (!merged.includes(value)) merged.push(value);
  });
  return merged;
};

const resolveActiveTeam = (
  profile: Pick<Profile, "team" | "teamAnchor" | "teamScopes">,
  preferred?: Team | ""
): Team | undefined => {
  const scopes = sanitizeTeamScopeArray(profile.teamScopes);
  const anchor = normalizeTeam(profile.teamAnchor ?? profile.team);
  const preferredTeam = preferred ? normalizeTeam(preferred) : undefined;
  if (preferredTeam && scopes.includes(preferredTeam)) return preferredTeam;
  if (anchor && scopes.includes(anchor)) return anchor;
  return scopes[0] ?? anchor ?? preferredTeam;
};

export const normalizeInactiveTeams = (value: unknown): InactiveTeamMap => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const next: InactiveTeamMap = {};
  Object.entries(value as Record<string, unknown>).forEach(([key, entry]) => {
    const team = normalizeTeam(key);
    if (!team || !entry || typeof entry !== "object") return;
    const raw = entry as Record<string, unknown>;
    const reason =
      raw.reason === "graduated" || raw.reason === "left" || raw.reason === "movedUp"
        ? raw.reason
        : null;
    if (!reason) return;
    const to = normalizeTeam(raw.to);
    // A move with nowhere to go, or to itself, hides nobody.
    if (reason === "movedUp" && (!to || to === team)) return;
    const at = Number(raw.at);
    next[team] = {
      reason,
      ...(reason === "movedUp" && to ? { to } : {}),
      ...(typeof raw.seasonId === "string" && raw.seasonId ? { seasonId: raw.seasonId } : {}),
      ...(typeof raw.rolloverId === "string" && raw.rolloverId
        ? { rolloverId: raw.rolloverId }
        : {}),
      ...(Number.isFinite(at) && at > 0 ? { at } : {}),
      ...(typeof raw.by === "string" && raw.by ? { by: raw.by } : {}),
    };
  });
  return next;
};

export function isInactiveOnTeam(
  source: { inactiveTeams?: InactiveTeamMap } | null | undefined,
  team: Team | "" | null | undefined
): boolean {
  if (!source?.inactiveTeams || !team) return false;
  return Boolean(source.inactiveTeams[team as Team]);
}

/** Follows junior high -> varsity moves: the team an athlete is on now. */
export function resolveMovedTeam(
  inactiveTeams: InactiveTeamMap | undefined,
  team: Team | undefined
): Team | undefined {
  let current = team;
  for (let hops = 0; current && hops < TEAM_DEFINITIONS.length; hops += 1) {
    const info = inactiveTeams?.[current];
    if (!info || info.reason !== "movedUp" || !info.to) break;
    current = info.to;
  }
  return current;
}

type TeamMembership = {
  team?: Team;
  teamAnchor?: Team;
  teamScopes: Team[];
  teamData: Partial<Record<Team, TeamTrainingState>>;
};

/**
 * Applies `inactiveTeams` to what is stored on a profile. Stored team fields
 * are left alone when a season starts (any device may still rewrite them), so
 * who is on which team is worked out here, every time a profile is read.
 *
 * `forRoster` is the coach's view: a team the athlete is inactive on is always
 * dropped. For the athlete's own view a graduated or left team is kept when it
 * is their only one, so they can still open their history.
 */
const applyTeamStatus = (
  membership: TeamMembership,
  inactiveTeams: InactiveTeamMap,
  options?: { forRoster?: boolean }
): TeamMembership => {
  const inactiveIds = Object.keys(inactiveTeams) as Team[];
  if (inactiveIds.length === 0) return membership;

  const teamData = { ...membership.teamData };
  let scopes = [...membership.teamScopes];

  inactiveIds.forEach((from) => {
    const info = inactiveTeams[from];
    if (!info || info.reason !== "movedUp") return;
    const to = resolveMovedTeam(inactiveTeams, from);
    if (!to || to === from || inactiveTeams[to]) return;
    if (!scopes.includes(to)) {
      const index = scopes.indexOf(from);
      if (index >= 0) scopes.splice(index, 0, to);
      else scopes.push(to);
    }
    const fromSlice = teamData[from];
    const toSlice = teamData[to];
    const toHasMax = Boolean(toSlice?.tm && Object.keys(toSlice.tm).length);
    if (fromSlice && !toHasMax) {
      teamData[to] = { ...fromSlice, ...(toSlice ?? {}), tm: fromSlice.tm, oneRm: fromSlice.oneRm };
    }
  });

  const active = scopes.filter((entry) => !inactiveTeams[entry]);
  const keepAll = !options?.forRoster && active.length === 0;
  if (!keepAll) scopes = active;

  const settle = (value: Team | undefined): Team | undefined => {
    if (!value) return value;
    const moved = resolveMovedTeam(inactiveTeams, value);
    if (moved && !inactiveTeams[moved]) return moved;
    if (keepAll) return value;
    return scopes[0] ?? (options?.forRoster ? undefined : value);
  };

  return {
    team: settle(membership.team),
    teamAnchor: settle(membership.teamAnchor),
    teamScopes: scopes,
    teamData,
  };
};

const buildTeamTrainingState = (profile: Partial<Profile>): TeamTrainingState => {
  const tm = normalizeLiftMap(profile.tm);
  const oneRm = normalizeLiftMap(profile.oneRm);
  const liftWeeks = normalizeLiftWeekMap(profile.liftWeeks);
  const liftCycles = normalizeLiftCycleMap(profile.liftCycles);
  const state: TeamTrainingState = {
    tm,
    oneRm,
    currentWeek: normalizeWeek(profile.currentWeek) ?? 1,
    currentCycle: normalizeCycle(profile.currentCycle) ?? 1,
  };
  if (Object.keys(liftWeeks).length) state.liftWeeks = liftWeeks;
  if (Object.keys(liftCycles).length) state.liftCycles = liftCycles;
  return state;
};

const mergeActiveTeamData = (
  profile: Partial<Profile>,
  activeTeam?: Team
): Partial<Record<Team, TeamTrainingState>> => {
  const base = normalizeTeamTrainingMap(profile.teamData);
  if (!activeTeam) return base;
  const next = { ...base };
  const incoming = buildTeamTrainingState(profile);
  const existing = next[activeTeam] ?? {};
  next[activeTeam] = { ...existing, ...incoming };
  return next;
};

const profRef = (database: Firestore, uid: string) =>
  doc(database, "athletes", uid, "profile", "main");

let ensurePromise: Promise<string> | null = null;
let roleCache: string[] | null = null;
let rolePromise: Promise<string[]> | null = null;

type RoleListener = (roles: string[]) => void;

const roleListeners = new Set<RoleListener>();

const canonicalizeRoles = (roles: string[]): string[] =>
  Array.from(
    new Set(
      roles
        .map((role) => (typeof role === "string" ? role.trim().toLowerCase() : ""))
        .filter(Boolean)
    )
  ).sort();

const rolesMatch = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
};

const emitRoleChange = (roles: string[]) => {
  roleListeners.forEach((listener) => {
    try {
      listener([...roles]);
    } catch (err) {
      console.warn("Role listener failed", err);
    }
  });
};

const applyRoleCache = (roles: string[]) => {
  const canonical = canonicalizeRoles(roles);
  if (roleCache && rolesMatch(roleCache, canonical)) return;
  roleCache = canonical;
  emitRoleChange(canonical);
};

const clearRoleCache = () => {
  roleCache = null;
  emitRoleChange([]);
};

export function subscribeToRoleChanges(listener: RoleListener): () => void {
  roleListeners.add(listener);
  if (roleCache) {
    try {
      listener([...roleCache]);
    } catch (err) {
      console.warn("Role listener failed", err);
    }
  }
  return () => {
    roleListeners.delete(listener);
  };
}

export async function ensureAnon(): Promise<string> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  if (!auth) return LOCAL_UID;
  if (auth.currentUser?.uid) return auth.currentUser.uid;
  if (ensurePromise) return ensurePromise;

  ensurePromise = new Promise<string>((resolve) => {
    const finish = (value: string) => {
      ensurePromise = null;
      resolve(value);
    };
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (user?.uid) {
        unsub();
        finish(user.uid);
      }
    });
  });

  return ensurePromise;
}

const roleRef = (database: Firestore, uid: string) =>
  doc(database, "roles", uid);

const sanitizeRoleArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return canonicalizeRoles(value);
};

const sanitizeTeamScopeArray = (value: unknown): Team[] => {
  if (!Array.isArray(value)) return [];
  const scoped = value
    .map((entry) => normalizeTeam(entry) ?? null)
    .filter((entry): entry is Team => Boolean(entry));
  return Array.from(new Set(scoped));
};

const teamScopesEqual = (a: Team[], b: Team[]): boolean => {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
};

const deriveFallbackTeamScopes = (data: any): Team[] => {
  const anchor = normalizeTeam(
    data?.teamAnchor ?? data?.team ?? data?.lastTeam ?? null
  );
  if (anchor) {
    return resolveTeamScopes(anchor);
  }
  return DEFAULT_TEAM_SCOPE;
};

const maybeRepairLegacyRoleDoc = async (
  database: Firestore,
  uid: string,
  normalizedRoles: string[],
  data: any
) => {
  if (!database) return;
  // Roles themselves are only ever written by the coachSignIn Cloud Function;
  // Firestore rules reject a browser that tries. Team scopes are still ours
  // to fill in.
  const storedScopes = sanitizeTeamScopeArray(data?.teamScopes);
  const needsTeamScopeRepair =
    storedScopes.length === 0 &&
    (normalizedRoles.includes("coach") || normalizedRoles.includes("admin"));

  if (!needsTeamScopeRepair) return;

  try {
    await setDoc(
      roleRef(database, uid),
      {
        updatedAt: serverTimestamp(),
        teamScopes: deriveFallbackTeamScopes(data),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn("Failed to repair legacy role doc", err);
  }
};

/**
 * Session-storage flag read by the sign-in screens to explain why a coach was
 * sent back to sign in.
 */
export const COACH_REAUTH_NOTICE_KEY = "pl-strength-coach-reauth";

const STAFF_ROLES = ["admin", "coach"];
// Must match STAFF_SESSION_VERSION in firebase-functions/coachSignIn.js and
// the number in firestore.rules.
const STAFF_SESSION_VERSION = 2;

/**
 * What the server granted this session. The coachSignIn Cloud Function records
 * coach / admin on the Auth account (custom claims) and signs the coach in with
 * a custom token that carries claims for that sign-in; Firestore rules accept
 * exactly that and nothing else, so the app reads the same facts. A role written in the roles document is only a
 * label for lists: it grants nothing.
 */
const staffRolesFromSession = async (
  auth: FirebaseHandles["auth"] | undefined,
  uid: string
): Promise<string[] | null> => {
  const user = auth?.currentUser;
  if (!user || user.uid !== uid) return [];
  try {
    // Same test as isCoach() / isAdmin() in firestore.rules.
    const token = await user.getIdTokenResult();
    const claims = token.claims ?? {};
    if (token.signInProvider !== "custom") return [];
    if (claims.staffSession !== STAFF_SESSION_VERSION || claims.coach !== true) return [];
    return claims.admin === true && claims.adminSession === true ? ["admin", "coach"] : ["coach"];
  } catch (err) {
    // Usually a device with no signal whose session needs refreshing. That is
    // "could not check", not "the server said no".
    console.warn("Failed to read session roles", err);
    return null;
  }
};

/**
 * Roles for the signed-in user: staff roles come from the session (see above),
 * everything else from the roles document.
 *
 * A coach who was signed in before sign-in moved to the server has a document
 * that says "coach" but a session that does not. Sign them out once so they
 * type the coach code again and get a server-issued session. Only coach
 * accounts are sent back: the server can never issue a coach session to any
 * other kind of account, so signing those out would lock them out for good.
 */
const resolveRolesFromDoc = async (
  auth: FirebaseHandles["auth"] | undefined,
  uid: string,
  data: any
): Promise<string[]> => {
  const documentRoles = normalizeRoles(data);
  const user = auth?.currentUser;
  if (!user || user.uid !== uid) return documentRoles;

  const sessionStaff = await staffRolesFromSession(auth, uid);
  const documentClaimsStaff = documentRoles.some((role) => STAFF_ROLES.includes(role));
  const isCoachAccount = (user.email ?? "").toLowerCase().startsWith("coach-");
  // The sign-in may have been replaced while the token was being read.
  if (auth?.currentUser?.uid !== uid) return [];
  if (sessionStaff === null) {
    // Could not check (offline). Never sign a coach out over that: keep what
    // the document says for a coach account so the screens stay put. This is
    // display only; the rules still decide what any request may read or write.
    return isCoachAccount
      ? documentRoles
      : documentRoles.filter((role) => !STAFF_ROLES.includes(role));
  }
  if (documentClaimsStaff && sessionStaff.length === 0 && isCoachAccount) {
    try {
      window.sessionStorage.setItem(COACH_REAUTH_NOTICE_KEY, "1");
    } catch {}
    void firebaseSignOut(auth).catch((err) =>
      console.warn("Failed to sign out legacy coach session", err)
    );
  }
  return canonicalizeRoles([
    ...documentRoles.filter((role) => !STAFF_ROLES.includes(role)),
    ...sessionStaff,
  ]);
};

const normalizeRoles = (raw: any): string[] => {
  if (!raw) return [];
  const baseList: string[] = Array.isArray(raw.roles)
    ? raw.roles
    : raw.role
    ? [raw.role]
    : [];
  const truthyKeys =
    typeof raw === "object" && raw
      ? Object.entries(raw)
          .filter(([key, value]) => {
            if (key === "roles" || key === "role") return false;
            // A marker an earlier version of coach sign-in wrote; not a role.
            if (key === "serverAuth") return false;
            if (typeof value === "boolean") return value;
            if (typeof value === "string") {
              const normalized = value.trim().toLowerCase();
              return normalized === "true" || normalized === "yes" || normalized === "1";
            }
            return false;
          })
          .map(([key]) => key)
      : [];
  const roles = [...baseList, ...truthyKeys];
  return canonicalizeRoles(roles);
};

async function fetchRoles(): Promise<string[]> {
  if (roleCache) return roleCache;
  if (rolePromise) return rolePromise;

  const handles = resolveHandles();
  const auth = handles?.auth;
  const database = handles?.db;
  const uid = auth?.currentUser?.uid;
  if (!database || !uid) {
    applyRoleCache([]);
    return [];
  }

  rolePromise = (async () => {
    try {
      const snap = await getDoc(roleRef(database, uid));
      const data = snap.data();
      const roles = await resolveRolesFromDoc(auth, uid, snap.exists() ? data : null);
      applyRoleCache(roles);
      if (snap.exists()) {
        await maybeRepairLegacyRoleDoc(database, uid, roles, data);
      }
      return roles;
    } finally {
      rolePromise = null;
    }
  })();

  return rolePromise;
}

export async function refreshRoles(targetUid?: string): Promise<string[]> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  const database = handles?.db;
  const uid = targetUid ?? auth?.currentUser?.uid;
  if (!database || !uid) {
    applyRoleCache([]);
    return [];
  }
  const snap = await getDoc(roleRef(database, uid));
  const data = snap.data();
  const roles = await resolveRolesFromDoc(auth, uid, snap.exists() ? data : null);
  applyRoleCache(roles);
  if (snap.exists()) {
    await maybeRepairLegacyRoleDoc(database, uid, roles, data);
  }
  return roles;
}

export async function getUid(): Promise<string | null> {
  const uid = await ensureAnon();
  if (!uid || uid === LOCAL_UID) return null;
  return uid;
}

function normalizeProfileData(data: Record<string, any>, targetUid: string): Profile {
  const storedTeam = normalizeTeam(data.team);
  const storedAnchor = normalizeTeam(data.teamAnchor ?? data.team);
  const storedTeamData = normalizeTeamTrainingMap(data.teamData);
  const teamDataTeams = Object.keys(storedTeamData)
    .map((entry) => normalizeTeam(entry))
    .filter((entry): entry is Team => Boolean(entry));
  const inactiveTeams = normalizeInactiveTeams(data.inactiveTeams);
  const { team, teamAnchor, teamScopes, teamData } = applyTeamStatus(
    {
      team: storedTeam,
      teamAnchor: storedAnchor,
      teamScopes: mergeTeamScopes(
        sanitizeTeamScopeArray(data.teamScopes),
        storedTeam,
        storedAnchor,
        teamDataTeams
      ),
      teamData: storedTeamData,
    },
    inactiveTeams
  );
  const preferredTeam =
    typeof window !== "undefined" ? getStoredTeamSelection() : "";
  const activeTeam = resolveActiveTeam(
    { team, teamAnchor, teamScopes },
    preferredTeam
  );
  const activeState = activeTeam ? teamData[activeTeam] : undefined;
  const createdAt = toMillis(data.createdAt);
  const updatedAt = toMillis(data.updatedAt);
  const legacyTm = normalizeLiftMap(data.tm);
  const legacyOneRm = normalizeLiftMap(data.oneRm);
  const legacyLiftWeeks = normalizeLiftWeekMap(data.liftWeeks);
  const legacyLiftCycles = normalizeLiftCycleMap(data.liftCycles);
  const height = normalizeHeight(data.height);
  const weight = normalizeWeight(data.weight);
  const graduationYear = normalizeGraduationYear(data.graduationYear);
  const dash40 = normalizeDash40(data.dash40);
  const benchRepsWeight = normalizeBenchRepsWeight(data.benchRepsWeight);
  const benchReps = normalizeBenchReps(data.benchReps);
  const broadJumpFt = normalizeBroadJumpFt(data.broadJumpFt);
  const broadJumpIn = normalizeBroadJumpIn(data.broadJumpIn);
  const verticalJump = normalizeVerticalJump(data.verticalJump);
  const threeCone = normalizeThreeCone(data.threeCone);
  const shuttle = normalizeShuttle(data.shuttle);
  const liftWeeks =
    activeState?.liftWeeks && Object.keys(activeState.liftWeeks).length
      ? activeState.liftWeeks
      : legacyLiftWeeks;
  const liftCycles =
    activeState?.liftCycles && Object.keys(activeState.liftCycles).length
      ? activeState.liftCycles
      : legacyLiftCycles;
  const resolvedTeam = teamAnchor ?? team ?? activeTeam;
  return {
    uid: targetUid,
    firstName: data.firstName || "",
    lastName: data.lastName || "",
    unit: (data.unit || "lb") as Unit,
    createdAt: createdAt || undefined,
    updatedAt: updatedAt || undefined,
    updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
    ...(Object.keys(inactiveTeams).length ? { inactiveTeams } : {}),
    height,
    weight,
    graduationYear,
    team: resolvedTeam,
    teamScopes,
    teamAnchor: teamAnchor ?? resolvedTeam,
    teamData,
    liftWeeks: Object.keys(liftWeeks).length ? liftWeeks : undefined,
    liftCycles: Object.keys(liftCycles).length ? liftCycles : undefined,
    tm: activeState?.tm && Object.keys(activeState.tm).length ? activeState.tm : legacyTm,
    oneRm:
      activeState?.oneRm && Object.keys(activeState.oneRm).length
        ? activeState.oneRm
        : legacyOneRm,
    accessCode: data.accessCode ?? null,
    equipment: normalizeEquipment(data.equipment as EquipmentSettings | undefined),
    currentWeek: activeState?.currentWeek ?? normalizeWeek(data.currentWeek),
    currentCycle: activeState?.currentCycle ?? normalizeCycle(data.currentCycle),
    dash40,
    benchRepsWeight,
    benchReps,
    broadJumpFt,
    broadJumpIn,
    verticalJump,
    threeCone,
    shuttle,
  };
}

// Share overlapping reads, but never serve an old training max or access code.
const profileReads = createReadCache<DocumentSnapshot>();
const rosterReads = createReadCache<QuerySnapshot>();

function invalidateProfile(uid: string) {
  profileReads.invalidate(uid);
  rosterReads.clear();
}

export async function loadProfileRemote(uid?: string): Promise<Profile | null> {
  const targetUid = uid ?? await getUid();
  if (!targetUid) return null;
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return null;
  const snap = await profileReads.read(handles.auth?.currentUser, targetUid, () =>
    getDoc(profRef(database, targetUid))
  );
  if (!snap.exists()) return null;
  const profile = normalizeProfileData(snap.data() || {}, targetUid);
  if (handles?.auth?.currentUser?.uid === targetUid) {
    reconcileStoredTeams(profile);
  }
  return profile;
}

/**
 * This device remembers which team its athlete last picked, and the lifting
 * screens tag and filter sessions by that. After a move up (or leaving a team
 * while still on another) the remembered team is one the athlete is no longer
 * on: switch it, or their history would look empty and new lifts would be
 * filed under the old team. Does nothing for anyone without `inactiveTeams`.
 */
function reconcileStoredTeams(profile: Profile): void {
  if (typeof window === "undefined") return;
  const inactive = profile.inactiveTeams;
  if (!inactive || Object.keys(inactive).length === 0) return;
  const scopes = profile.teamScopes ?? [];
  const gone = (team: Team) => Boolean(inactive[team]) && !scopes.includes(team);
  try {
    const storedScopes = getStoredTeamScopes();
    if (storedScopes.some(gone)) {
      setStoredTeamScopes(scopes);
    }
    const selection = getStoredTeamSelection();
    if (selection && gone(selection)) {
      const moved = resolveMovedTeam(inactive, selection);
      const next = moved && scopes.includes(moved) ? moved : profile.team ?? scopes[0] ?? "";
      setStoredTeamSelection(next && !gone(next as Team) ? next : "");
    }
  } catch (_) {
    // storage unavailable: the profile itself is still right
  }
}

export async function saveProfile(
  p: Profile,
  options?: {
    skipLocal?: boolean;
    requireRemote?: boolean;
    // The team whose training numbers sit at the top level of `p`. Defaults to
    // the team selected on this device.
    activeTeam?: Team;
  }
) {
  const handles = resolveHandles();
  const database = handles?.db;
  const requireRemote = options?.requireRemote === true;
  const actorUid = handles?.auth?.currentUser?.uid ?? null;
  const normalizedEquipment = normalizeEquipment(p.equipment);
  const normalizedHeight = normalizeHeight(p.height);
  const normalizedWeight = normalizeWeight(p.weight);
  const normalizedGraduationYear = normalizeGraduationYear(p.graduationYear);
  const normalizedTeam = normalizeTeam(p.team);
  const normalizedAnchor = normalizeTeam(p.teamAnchor ?? p.team);
  const baseTeamScopes = sanitizeTeamScopeArray(p.teamScopes);
  const teamDataTeams = Object.keys(normalizeTeamTrainingMap(p.teamData))
    .map((entry) => normalizeTeam(entry))
    .filter((entry): entry is Team => Boolean(entry));
  const storedSelection =
    typeof window !== "undefined" ? getStoredTeamSelection() : "";
  const activeTeam = resolveActiveTeam(
    { team: normalizedTeam, teamAnchor: normalizedAnchor, teamScopes: baseTeamScopes },
    normalizeTeam(options?.activeTeam) ?? storedSelection
  );
  const resolvedTeam = normalizedAnchor ?? normalizedTeam ?? activeTeam;
  const mergedScopes = mergeTeamScopes(
    baseTeamScopes,
    teamDataTeams,
    resolvedTeam,
    activeTeam
  );
  const mergedTeamData = mergeActiveTeamData(p, activeTeam);
  const normalizedCreatedAt = toMillis(p.createdAt);
  const normalizedProfile: Profile = {
    ...p,
    team: resolvedTeam,
    teamAnchor: normalizedAnchor ?? resolvedTeam,
    teamScopes: mergedScopes,
    teamData: mergedTeamData,
    height: normalizedHeight,
    weight: normalizedWeight,
    graduationYear: normalizedGraduationYear,
    liftWeeks: normalizeLiftWeekMap(p.liftWeeks),
    liftCycles: normalizeLiftCycleMap(p.liftCycles),
    tm: normalizeLiftMap(p.tm),
    oneRm: normalizeLiftMap(p.oneRm),
    equipment: normalizedEquipment,
    currentWeek: normalizeWeek(p.currentWeek),
    currentCycle: normalizeCycle(p.currentCycle),
    createdAt: normalizedCreatedAt || undefined,
  };
  if (!database) {
    if (options?.skipLocal || requireRemote) {
      throw new Error("Firebase is not available to sync this profile right now.");
    }
    saveProfileLocal({
      ...normalizedProfile,
      createdAt: normalizedProfile.createdAt ?? Date.now(),
    });
    return;
  }
  const ref = profRef(database, p.uid);
  const payload: Record<string, any> = {
    firstName: normalizedProfile.firstName || "",
    lastName: normalizedProfile.lastName || "",
    unit: normalizedProfile.unit || "lb",
    team: normalizedProfile.team || null,
    tm: normalizedProfile.tm || {},
    oneRm: normalizedProfile.oneRm || {},
    accessCode: normalizedProfile.accessCode ?? null,
    equipment: normalizedEquipment,
    updatedAt: serverTimestamp(),
    updatedBy: actorUid ?? normalizedProfile.uid ?? null,
  };
  // A detail the caller did not hand over at all is left as stored. One that is
  // present but empty (the Profile form clearing a box) is written as null.
  const detailValues: Record<(typeof PROFILE_DETAIL_KEYS)[number], number | undefined> = {
    height: normalizedHeight,
    weight: normalizedWeight,
    graduationYear: normalizedGraduationYear,
    dash40: normalizeDash40(p.dash40),
    benchRepsWeight: normalizeBenchRepsWeight(p.benchRepsWeight),
    benchReps: normalizeBenchReps(p.benchReps),
    broadJumpFt: normalizeBroadJumpFt(p.broadJumpFt),
    broadJumpIn: normalizeBroadJumpIn(p.broadJumpIn),
    verticalJump: normalizeVerticalJump(p.verticalJump),
    threeCone: normalizeThreeCone(p.threeCone),
    shuttle: normalizeShuttle(p.shuttle),
  };
  PROFILE_DETAIL_KEYS.forEach((key) => {
    if (key in p) {
      payload[key] = detailValues[key] ?? null;
    }
  });
  if (normalizedProfile.teamAnchor) {
    payload.teamAnchor = normalizedProfile.teamAnchor;
  }
  if (normalizedProfile.teamScopes && normalizedProfile.teamScopes.length > 0) {
    payload.teamScopes = normalizedProfile.teamScopes;
  }
  if (normalizedProfile.teamData && Object.keys(normalizedProfile.teamData).length > 0) {
    payload.teamData = normalizedProfile.teamData;
  }
  if (normalizedProfile.liftWeeks && Object.keys(normalizedProfile.liftWeeks).length > 0) {
    payload.liftWeeks = normalizedProfile.liftWeeks;
  }
  if (normalizedProfile.liftCycles && Object.keys(normalizedProfile.liftCycles).length > 0) {
    payload.liftCycles = normalizedProfile.liftCycles;
  }
  if (normalizedProfile.currentWeek) {
    payload.currentWeek = normalizedProfile.currentWeek;
  }
  if (normalizedProfile.currentCycle) {
    payload.currentCycle = normalizedProfile.currentCycle;
  }
  const snap = await getDoc(ref);
  const existingCreatedAt = snap.exists() ? toMillis((snap.data() as any)?.createdAt) : 0;
  const persistedCreatedAt = existingCreatedAt || normalizedProfile.createdAt || Date.now();
  if (snap.exists()) {
    await updateDoc(ref, payload);
  } else {
    await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
  }
  invalidateProfile(p.uid);
  if (!options?.skipLocal) {
    saveProfileLocal({
      ...normalizedProfile,
      createdAt: persistedCreatedAt,
    });
  }
}

// Update athlete's current week
export async function updateAthleteWeek(uid: string, week: 1 | 2 | 3): Promise<void> {
  const profile = await loadProfileRemote(uid);
  if (!profile) {
    throw new Error("Athlete profile not found.");
  }
  const nextLiftWeeks: LiftWeekMap = { ...(profile.liftWeeks ?? {}) };
  const nextLiftCycles: LiftCycleMap = { ...(profile.liftCycles ?? {}) };
  const baseCycle = normalizeCycle(profile.currentCycle) ?? 1;
  LIFT_KEYS.forEach((lift) => {
    nextLiftWeeks[lift] = week;
    if (!nextLiftCycles[lift]) {
      nextLiftCycles[lift] = baseCycle;
    }
  });
  await saveProfile(
    {
      ...profile,
      liftWeeks: nextLiftWeeks,
      liftCycles: nextLiftCycles,
      currentWeek: week,
    },
    { skipLocal: true, requireRemote: true }
  );
}

// Calculate TM increase suggestions based on Week 3 AMRAP performance
export async function calculateTMSuggestions(uid: string): Promise<{
  bench?: number;
  squat?: number;
  deadlift?: number;
}> {
  const profile = await loadProfileRemote(uid);
  if (!profile || !profile.tm) return {};
  
  const activeTeam =
    typeof window !== "undefined" ? normalizeTeam(getStoredTeamSelection()) : profile.team;
  invalidateSessionReads(uid);
  const sessions = await fetchAthleteSessions(uid, 12, activeTeam ?? profile.team);
  const week3Sessions = sessions.filter(s => s.week === 3);
  
  const suggestions: Record<string, number> = {};
  
  (['bench', 'squat', 'deadlift'] as const).forEach(lift => {
    const currentTM = profile.tm?.[lift];
    if (!currentTM) return;
    
    // Find most recent Week 3 session for this lift
    const recentWeek3 = week3Sessions
      .filter(s => s.lift === lift)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    
    if (!recentWeek3) return;
    
    // Standard progression: +5 lb or +2.5 kg for upper, +10 lb or +5 kg for lower
    const unit = profile.unit || 'lb';
    const isLower = lift === 'squat' || lift === 'deadlift';
    
    if (unit === 'lb') {
      suggestions[lift] = isLower ? 10 : 5;
    } else {
      suggestions[lift] = isLower ? 5 : 2.5;
    }
  });
  
  return suggestions;
}

// Advance entire cycle - move to Week 1 and optionally increase TMs
export async function advanceCycle(uid: string, tmIncreases?: {
  bench?: number;
  squat?: number;
  deadlift?: number;
}): Promise<void> {
  const profile = await loadProfileRemote(uid);
  if (!profile) throw new Error("Profile not found");
  
  const nextCycle = (normalizeCycle(profile.currentCycle) ?? 1) + 1;
  const nextLiftWeeks: LiftWeekMap = { ...(profile.liftWeeks ?? {}) };
  const nextLiftCycles: LiftCycleMap = { ...(profile.liftCycles ?? {}) };
  LIFT_KEYS.forEach((lift) => {
    nextLiftWeeks[lift] = 1;
    nextLiftCycles[lift] = nextCycle;
  });
  const updatedProfile: Profile = {
    ...profile,
    liftWeeks: nextLiftWeeks,
    liftCycles: nextLiftCycles,
    currentWeek: 1,
    currentCycle: nextCycle,
  };
  
  if (tmIncreases) {
    const nextTm: NonNullable<Profile["tm"]> = { ...(profile.tm ?? {}) };
    (["bench", "squat", "deadlift"] as const).forEach((lift) => {
      const current = profile.tm?.[lift];
      const increment = tmIncreases[lift];
      if (typeof current === "number" && Number.isFinite(current) && typeof increment === "number") {
        nextTm[lift] = current + increment;
      }
    });
    updatedProfile.tm = nextTm;
  }
  
  await saveProfile(updatedProfile, { skipLocal: true, requireRemote: true });
}

export const normalizePasscodeDigits = (code: string): string =>
  code.replace(/\D+/g, "").slice(0, 4);

const sanitizeAthleteName = (value: string): string =>
  value.trim().replace(/\s+/g, " ");

export const buildAthleteEmail = (firstName: string, lastName: string): string => {
  const canonical = `${firstName}${lastName}`.toLowerCase().replace(/[^a-z]/g, "");
  return `${canonical}@pl.strength`;
};

const passcodeToPassword = (code: string) => `${code}pl!`;

export class AthleteAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "AthleteAuthError";
  }
}

export type AthleteSignInOptions = {
  firstName: string;
  lastName: string;
  passcodeDigits: string;
  team?: Team | "";
};

export type AthleteSignInResult = {
  profile: Profile;
  createdAccount: boolean;
  credential: UserCredential | null;
  /** The team the athlete is actually signed in for (after following any move-up). */
  resolvedTeam?: Team;
};

export async function signInOrCreateAthleteAccount(
  options: AthleteSignInOptions
): Promise<AthleteSignInResult> {
  const auth = fb.auth;
  if (!auth) {
    throw new AthleteAuthError("auth/unavailable", "Firebase auth is unavailable.");
  }

  const first = options.firstName.trim();
  const last = options.lastName.trim();
  const code = options.passcodeDigits.trim();

  const email = buildAthleteEmail(first, last);
  const password = passcodeToPassword(code);

  let credential: UserCredential | null = null;
  let createdAccount = false;

  try {
    credential = await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    const error = err as AuthError;
    // Try to create account for any auth failure - if email exists, we'll get a specific error
    const canCreate =
      error.code === "auth/user-not-found" ||
      error.code === "auth/invalid-credential" ||
      error.code === "auth/wrong-password";

    if (canCreate) {
      try {
        credential = await createUserWithEmailAndPassword(auth, email, password);
        createdAccount = true;
      } catch (createErr: any) {
        const createError = createErr as AuthError;
        // If email already exists, the original password was wrong
        if (createError.code === "auth/email-already-in-use") {
          throw new AthleteAuthError("auth/wrong-password", "Incorrect passcode.");
        }
        throw createError;
      }
    } else {
      throw error;
    }
  }

  const uid = credential?.user?.uid ?? auth.currentUser?.uid;
  if (!uid) {
    throw new AthleteAuthError("auth/internal-error", "We could not sign you in.");
  }

  let existingProfile: Profile | null = null;
  try {
    existingProfile = await loadProfileRemote(uid);
  } catch (err) {
    console.warn("Failed to load existing profile before athlete save", err);
    if (!createdAccount) {
      // Saving now would write blank training maxes and weeks over the real ones.
      throw new AthleteAuthError(
        "profile/unavailable",
        "We could not load the athlete profile. Check the connection and try again."
      );
    }
  }

  // Skip passcode uniqueness check - athletes are unique by name/email
  // Passcode can be reused as long as the first+last name combination is unique

  // An athlete who was moved up may still pick their old team out of habit.
  const resolvedTeam = options.team
    ? resolveMovedTeam(existingProfile?.inactiveTeams, normalizeTeam(options.team))
    : normalizeTeam(existingProfile?.team);
  const teamAnchor = normalizeTeam(existingProfile?.teamAnchor ?? existingProfile?.team) ?? resolvedTeam;
  const existingTeamData = normalizeTeamTrainingMap(existingProfile?.teamData);
  const activeState = resolvedTeam ? existingTeamData[resolvedTeam] : undefined;
  const tm = activeState?.tm ?? existingProfile?.tm ?? {};
  const oneRm = activeState?.oneRm ?? existingProfile?.oneRm ?? {};
  const liftWeeks = activeState?.liftWeeks ?? existingProfile?.liftWeeks;
  const liftCycles = activeState?.liftCycles ?? existingProfile?.liftCycles;
  const currentWeek = activeState?.currentWeek ?? existingProfile?.currentWeek ?? 1;
  const currentCycle = activeState?.currentCycle ?? existingProfile?.currentCycle ?? 1;
  const nextTeamData = mergeActiveTeamData(
    {
      tm,
      oneRm,
      liftWeeks,
      liftCycles,
      currentWeek,
      currentCycle,
      teamData: existingTeamData,
    },
    resolvedTeam
  );
  const teamScopes = mergeTeamScopes(
    sanitizeTeamScopeArray(existingProfile?.teamScopes),
    Object.keys(existingTeamData)
      .map((entry) => normalizeTeam(entry))
      .filter((entry): entry is Team => Boolean(entry)),
    teamAnchor,
    resolvedTeam
  );
  const profile: Profile = {
    uid,
    firstName: first,
    lastName: last,
    unit: existingProfile?.unit ?? "lb",
    team: teamAnchor ?? resolvedTeam,
    teamAnchor: teamAnchor ?? resolvedTeam,
    teamScopes,
    teamData: nextTeamData,
    liftWeeks,
    liftCycles,
    tm,
    oneRm,
    accessCode: code,
    equipment: normalizeEquipment(existingProfile?.equipment),
    currentWeek,
    currentCycle,
    ...(existingProfile?.inactiveTeams
      ? { inactiveTeams: existingProfile.inactiveTeams }
      : {}),
    ...carryProfileDetails(existingProfile),
  };

  // The numbers above belong to the team picked at sign-in, which is not yet
  // this device's selected team.
  await saveProfile(profile, { requireRemote: true, activeTeam: resolvedTeam });

  return {
    profile,
    createdAccount,
    credential,
    resolvedTeam,
  };
}

export type CreateAthleteAccountOptions = {
  firstName: string;
  lastName: string;
  passcodeDigits: string;
  team: Team | "";
};

export type CreateAthleteAccountResult = {
  profile: Profile;
  createdAccount: boolean;
  // Set when the athlete already existed but had graduated from, left or
  // moved up from this team: adding them puts them back on its roster.
  restoredTeam?: Team;
};

export async function createAthleteAccount(
  options: CreateAthleteAccountOptions
): Promise<CreateAthleteAccountResult> {
  const secondaryAuth = getSecondaryAuth();
  if (!secondaryAuth) {
    throw new AthleteAuthError("auth/unavailable", "Firebase auth is unavailable.");
  }

  const first = sanitizeAthleteName(options.firstName);
  const last = sanitizeAthleteName(options.lastName);
  const code = normalizePasscodeDigits(options.passcodeDigits);

  if (!first || !last) {
    throw new AthleteAuthError("auth/invalid-name", "Enter first and last name.");
  }
  if (code.length !== 4) {
    throw new AthleteAuthError("auth/invalid-passcode", "Passcode must be 4 digits.");
  }
  if (!options.team) {
    throw new AthleteAuthError("auth/invalid-team", "Select a team before saving.");
  }

  const email = buildAthleteEmail(first, last);
  const password = passcodeToPassword(code);
  let credential: UserCredential | null = null;
  let createdAccount = false;

  try {
    credential = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    createdAccount = true;
  } catch (err: any) {
    const error = err as AuthError;
    if (error.code === "auth/email-already-in-use") {
      try {
        credential = await signInWithEmailAndPassword(secondaryAuth, email, password);
      } catch (signInErr: any) {
        const signInError = signInErr as AuthError;
        if (signInError.code === "auth/wrong-password") {
          throw new AthleteAuthError("auth/wrong-password", "Incorrect passcode.");
        }
        throw signInError;
      }
    } else {
      throw error;
    }
  }

  const uid = credential?.user?.uid ?? secondaryAuth.currentUser?.uid;
  if (!uid) {
    throw new AthleteAuthError("auth/internal-error", "We could not create the athlete account.");
  }

  let existingProfile: Profile | null = null;
  try {
    existingProfile = await loadProfileRemote(uid);
  } catch (err) {
    console.warn("Failed to load existing profile before athlete save", err);
    if (!createdAccount) {
      // Saving now would write blank training maxes and weeks over the real ones.
      throw new AthleteAuthError(
        "profile/unavailable",
        "We could not load the athlete profile. Check the connection and try again."
      );
    }
  }

  const cleanupCreatedAccount = async () => {
    if (!createdAccount || !credential?.user) return;
    try {
      await credential.user.delete();
    } catch (deleteErr) {
      console.warn("Failed to clean up created athlete account", deleteErr);
    }
  };

  const codeStatus = await ensureAthleteCode(
    uid,
    code,
    existingProfile?.accessCode ?? null
  );

  if (codeStatus === "taken") {
    await cleanupCreatedAccount();
    throw new AthleteAuthError(
      "athlete-code/taken",
      "That code is already being used by another athlete."
    );
  }

  if (codeStatus === "unavailable") {
    await cleanupCreatedAccount();
    throw new AthleteAuthError(
      "athlete-code/unavailable",
      "We could not verify that code. Try again shortly."
    );
  }

  const resolvedTeam = options.team ? normalizeTeam(options.team) : normalizeTeam(existingProfile?.team);
  const teamAnchor = normalizeTeam(existingProfile?.teamAnchor ?? existingProfile?.team) ?? resolvedTeam;
  const existingTeamData = normalizeTeamTrainingMap(existingProfile?.teamData);
  const activeState = resolvedTeam ? existingTeamData[resolvedTeam] : undefined;
  const tm = activeState?.tm ?? existingProfile?.tm ?? {};
  const oneRm = activeState?.oneRm ?? existingProfile?.oneRm ?? {};
  const liftWeeks = activeState?.liftWeeks ?? existingProfile?.liftWeeks;
  const liftCycles = activeState?.liftCycles ?? existingProfile?.liftCycles;
  const currentWeek = activeState?.currentWeek ?? existingProfile?.currentWeek ?? 1;
  const currentCycle = activeState?.currentCycle ?? existingProfile?.currentCycle ?? 1;
  const nextTeamData = mergeActiveTeamData(
    {
      tm,
      oneRm,
      liftWeeks,
      liftCycles,
      currentWeek,
      currentCycle,
      teamData: existingTeamData,
    },
    resolvedTeam
  );
  const teamScopes = mergeTeamScopes(
    sanitizeTeamScopeArray(existingProfile?.teamScopes),
    Object.keys(existingTeamData)
      .map((entry) => normalizeTeam(entry))
      .filter((entry): entry is Team => Boolean(entry)),
    teamAnchor,
    resolvedTeam
  );
  const profile: Profile = {
    uid,
    firstName: first,
    lastName: last,
    unit: existingProfile?.unit ?? "lb",
    team: teamAnchor ?? resolvedTeam,
    teamAnchor: teamAnchor ?? resolvedTeam,
    teamScopes,
    teamData: nextTeamData,
    liftWeeks,
    liftCycles,
    tm,
    oneRm,
    accessCode: code,
    equipment: normalizeEquipment(existingProfile?.equipment),
    currentWeek,
    currentCycle,
    ...carryProfileDetails(existingProfile),
  };

  try {
    await saveProfile(profile, {
      skipLocal: true,
      requireRemote: true,
      activeTeam: resolvedTeam,
    });
  } catch (err) {
    await cleanupCreatedAccount();
    throw err;
  }

  try {
    await secondaryAuth.signOut();
  } catch (err) {
    console.warn("Failed to sign out secondary auth", err);
  }

  // A coach adding someone to a team is the plain way to bring them back.
  let restoredTeam: Team | undefined;
  if (resolvedTeam && existingProfile?.inactiveTeams?.[resolvedTeam]) {
    await setAthleteTeamInactive(uid, resolvedTeam, null);
    restoredTeam = resolvedTeam;
  }

  return {
    profile,
    createdAccount,
    ...(restoredTeam ? { restoredTeam } : {}),
  };
}

/**
 * Hide an athlete from one team's roster (graduated, left), or put them back
 * with `info: null`. Touches only that one entry, so nothing else on the
 * profile can be overwritten by it, and no other save can overwrite it.
 */
export async function setAthleteTeamInactive(
  uid: string,
  team: Team,
  info: InactiveTeamInfo | null
): Promise<void> {
  const database = resolveHandles()?.db;
  if (!database) {
    throw new Error("Firebase is not available to update this athlete right now.");
  }
  const normalizedTeam = normalizeTeam(team);
  if (!uid || !normalizedTeam) {
    throw new Error("Pick an athlete and a team first.");
  }
  const actorUid = resolveHandles()?.auth?.currentUser?.uid;
  const entry = info
    ? {
        reason: info.reason,
        ...(info.reason === "movedUp" && info.to ? { to: info.to } : {}),
        ...(info.seasonId ? { seasonId: info.seasonId } : {}),
        ...(info.rolloverId ? { rolloverId: info.rolloverId } : {}),
        at: info.at ?? Date.now(),
        ...(info.by ?? actorUid ? { by: info.by ?? actorUid } : {}),
      }
    : deleteField();
  await updateDoc(profRef(database, uid), {
    [`inactiveTeams.${normalizedTeam}`]: entry,
  });
  invalidateProfile(uid);
}

// listRoster via collectionGroup("profile")
export type RosterEntry = {
  uid: string;
  firstName?: string;
  lastName?: string;
  unit?: Unit;
  createdAt?: number;
  updatedAt?: number;
  updatedBy?: string | null;
  team?: Team;
  teamScopes?: Team[];
  teamAnchor?: Team;
  accessCode?: string | null;
  roles?: string[];
  // Teams this person graduated from, left or moved up from. Only filled when
  // listRoster is asked to include inactive athletes.
  inactiveTeams?: InactiveTeamMap;
};

/**
 * Everyone with a profile. `teamScopes` holds only the teams an athlete is
 * still on, and an athlete on none is left out. Pass `includeInactive` for the
 * roster's "Graduated / left" view: nobody is left out, and each row carries
 * `inactiveTeams` (the teams they are no longer on, and why).
 */
export async function listRoster(options?: {
  includeInactive?: boolean;
}): Promise<RosterEntry[]> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return [];
  try {
    await ensureAnon();
  } catch (err) {
    console.warn("ensureAnon failed before listRoster", err);
  }
  
  
  // Both collections are readable by staff. These roles only classify rows.
  // Authorization still comes from the signed-in user's custom claims.
  const viewer = handles.auth?.currentUser;
  const [snap, roleDocs] = await Promise.all([
    rosterReads.read(viewer, "profiles", () => getDocs(collectionGroup(database, "profile"))),
    rosterReads.read(viewer, "roles", () => getDocs(collection(database, "roles"))),
  ]);
  const rolesByUid = new Map(roleDocs.docs.map((row) => [row.id, normalizeRoles(row.data())]));

  const rows = snap.docs.map((docSnap) => {
    const data = docSnap.data();
    const parts = docSnap.ref.path.split("/");
    const uid = parts[1] || data.uid;
    const roles = rolesByUid.get(uid) ?? [];

    const storedTeam = normalizeTeam(data.team);
    const storedAnchor = normalizeTeam(data.teamAnchor ?? data.team);
    const storedTeamData = normalizeTeamTrainingMap(data.teamData);
    const storedScopes = mergeTeamScopes(
      sanitizeTeamScopeArray(data.teamScopes),
      storedAnchor,
      storedTeam,
      Object.keys(storedTeamData)
        .map((entry) => normalizeTeam(entry))
        .filter((entry): entry is Team => Boolean(entry))
    );
    const inactiveTeams = normalizeInactiveTeams(data.inactiveTeams);
    const hasInactive = Object.keys(inactiveTeams).length > 0;
    const active = applyTeamStatus(
      {
        team: storedTeam,
        teamAnchor: storedAnchor,
        teamScopes: storedScopes,
        teamData: storedTeamData,
      },
      inactiveTeams,
      { forRoster: true }
    );
    // Staff are never hidden: only athletes are rolled into a season.
    const onNoTeam = hasInactive && active.teamScopes.length === 0 && roles.length === 0;
    if (onNoTeam && !options?.includeInactive) return null;
    const activeAnchor = hasInactive
      ? active.teamAnchor ?? active.team ?? active.teamScopes[0]
      : storedAnchor ?? storedTeam;
    const row: RosterEntry = {
      uid,
      firstName: data.firstName,
      lastName: data.lastName,
      unit: data.unit as Unit,
      createdAt: toMillis(data.createdAt) || undefined,
      updatedAt: toMillis(data.updatedAt) || undefined,
      updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
      team: activeAnchor ?? storedAnchor ?? storedTeam,
      teamAnchor: activeAnchor ?? storedAnchor ?? storedTeam,
      teamScopes: active.teamScopes,
      accessCode: data.accessCode ?? null,
      roles,
      ...(hasInactive && options?.includeInactive ? { inactiveTeams } : {}),
    };
    return row;
  });

  return rows.filter((row): row is RosterEntry => row !== null);
}

export async function backfillCreatedAtDates(): Promise<{ updated: number; skipped: number; errors: number }> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) throw new Error("Database unavailable");

  const secondaryAuth = getSecondaryAuth();

  let updated = 0;
  let skipped = 0;
  let errors = 0;

  try {
    const profilesSnapshot = await getDocs(collectionGroup(database, "profile"));

    for (const profileDoc of profilesSnapshot.docs) {
      const profile = profileDoc.data();
      const athleteId = profileDoc.ref.parent.parent?.id;

      if (!athleteId) {
        console.warn(`Skipping profile without athlete ID: ${profileDoc.id}`);
        skipped++;
        continue;
      }

      try {
        let createdAtDate: number | null = null;

        // 1. Try to get the account creation date from Firebase Auth
        if (secondaryAuth && profile.firstName && profile.lastName && profile.accessCode) {
          try {
            const email = buildAthleteEmail(profile.firstName, profile.lastName);
            const password = passcodeToPassword(profile.accessCode);
            const credential = await signInWithEmailAndPassword(secondaryAuth, email, password);
            const authCreationTime = credential.user.metadata.creationTime;
            if (authCreationTime) {
              createdAtDate = new Date(authCreationTime).getTime();
            }
          } catch (authErr) {
            console.warn(`Could not sign in as ${athleteId} to read auth creation time:`, authErr);
          }
        }

        // 2. Fall back to the athlete's first session date
        if (!createdAtDate) {
          const sessionsQuery = query(
            collectionGroup(database, "session"),
            where("athleteId", "==", athleteId),
            orderBy("createdAt", "asc"),
            limit(1)
          );

          const sessionsSnapshot = await getDocs(sessionsQuery);

          if (!sessionsSnapshot.empty) {
            const firstSession = sessionsSnapshot.docs[0].data();
            createdAtDate = toMillis(firstSession.createdAt);
          }
        }

        // 3. Last resort: fall back to today's date
        if (!createdAtDate) {
          createdAtDate = Date.now();
        }

        // Update the profile with the determined createdAt date
        await updateDoc(profileDoc.ref, { createdAt: createdAtDate });
        updated++;
        console.log(`Updated ${athleteId} with createdAt: ${new Date(createdAtDate).toLocaleDateString()}`);
      } catch (err) {
        console.error(`Failed to update ${athleteId}:`, err);
        errors++;
      }
    }
  } catch (err) {
    console.error("Backfill failed:", err);
    throw err;
  }

  return { updated, skipped, errors };
}


export type AccessHistory = {
  code: string;
  roles: string[];
  teamScopes: string[];
  teamAnchor: string | null;
  lastUsed: Timestamp;
};

type AccessHistoryRecord = Record<string, {
  roles: string[];
  teamScopes: string[];
  teamAnchor: string | null;
  lastUsed: Timestamp;
}>;

export async function getAccessHistory(): Promise<AccessHistory[]> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  const database = handles?.db;
  const uid = auth?.currentUser?.uid;
  if (!database || !uid) return [];

  const ref = roleRef(database, uid);
  const snap = await getDoc(ref);
  if (!snap.exists()) return [];

  const data = snap.data() as RolesDocument;
  if (!data.accessHistory) return [];

  const history = data.accessHistory as AccessHistoryRecord;
  return Object.entries(history).map(([code, record]) => ({
    code,
    roles: record.roles,
    teamScopes: record.teamScopes,
    teamAnchor: record.teamAnchor,
    lastUsed: record.lastUsed
  }));
}

export async function clearAccessHistory(): Promise<void> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  const database = handles?.db;
  const uid = auth?.currentUser?.uid;
  if (!database || !uid) return;

  const ref = roleRef(database, uid);
  await updateDoc(ref, {
    accessHistory: {},
    updatedAt: serverTimestamp()
  });
}

export async function getCurrentRoles(): Promise<string[]> {
  return await fetchRoles();
}

export async function isCoach(): Promise<boolean> {
  const roles = await fetchRoles();
  return roles.includes("coach") || roles.includes("admin");
}

export async function isAdmin(): Promise<boolean> {
  const roles = await fetchRoles();
  return roles.includes("admin");
}

export function resetRoleCache() {
  profileReads.clear();
  rosterReads.clear();
  sessionReads.clear();
  clearRoleCache();
  rolePromise = null;
}

export class CoachSignInError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "CoachSignInError";
  }
}

export type CoachSignInResult = {
  uid: string;
  roles: string[];
  isAdmin: boolean;
};

const COACH_SIGN_IN_OFFLINE =
  "We Could Not Reach The Server. Check Your Connection And Try Again.";

const COACH_SIGN_IN_MESSAGES: Record<string, string> = {
  "functions/not-found":
    "Coach Sign-In Is Not Set Up Yet. Ask Your Admin To Deploy The Sign-In Function.",
  "functions/unavailable": COACH_SIGN_IN_OFFLINE,
  "functions/deadline-exceeded": "The Server Took Too Long. Try Again.",
};

/**
 * Coach / admin sign-in. The code is checked on the server (the coachSignIn
 * Cloud Function), which also writes the role document and hands back a
 * sign-in token. The code is never compared, stored or derived in the browser.
 */
export async function signInCoachWithCode(options: {
  firstName: string;
  lastName: string;
  code: string;
}): Promise<CoachSignInResult> {
  const handles = resolveHandles();
  const auth = handles?.auth;
  const app = handles?.app;
  if (!auth || !app) {
    throw new CoachSignInError("auth/unavailable", "Firebase Auth Is Unavailable.");
  }

  let data: { token?: string; uid?: string; roles?: string[]; isAdmin?: boolean };
  try {
    const call = httpsCallable<
      { firstName: string; lastName: string; code: string },
      typeof data
    >(getFunctions(app), "coachSignIn");
    data = (await call(options)).data;
  } catch (err: any) {
    const code = typeof err?.code === "string" ? err.code : "functions/unknown";
    // Messages thrown deliberately by the function are written for coaches.
    const serverWorded =
      code === "functions/permission-denied" ||
      code === "functions/invalid-argument" ||
      code === "functions/failed-precondition" ||
      code === "functions/resource-exhausted";
    // A request that never left the device comes back as a plain "internal".
    const offline =
      code === "functions/internal" &&
      typeof navigator !== "undefined" &&
      navigator.onLine === false;
    throw new CoachSignInError(
      code,
      (serverWorded && err?.message) ||
        (offline ? COACH_SIGN_IN_OFFLINE : COACH_SIGN_IN_MESSAGES[code]) ||
        "We Could Not Sign You In. Try Again In A Moment."
    );
  }

  if (!data?.token) {
    throw new CoachSignInError("functions/internal", "We Could Not Sign You In. Try Again In A Moment.");
  }

  let credential: UserCredential;
  try {
    credential = await signInWithCustomToken(auth, data.token);
  } catch (err: any) {
    const code = typeof err?.code === "string" ? err.code : "auth/unknown";
    console.warn("Coach sign-in token was refused", err);
    throw new CoachSignInError(
      code,
      code === "auth/network-request-failed"
        ? COACH_SIGN_IN_OFFLINE
        : `Your Code Was Accepted, But This Device Could Not Finish Signing In (${code.replace(
            /^auth\//,
            ""
          )}). Try Again, Or Tell Your Admin.`
    );
  }
  const roles = canonicalizeRoles(Array.isArray(data.roles) ? data.roles : []);
  roleCache = null;
  applyRoleCache(roles);
  return {
    uid: credential.user.uid,
    roles,
    isAdmin: roles.includes("admin"),
  };
}

export type StaffCodeSlotStatus = {
  source: "custom" | "secret";
  configured: boolean;
  updatedAtMs: number | null;
  updatedByName: string | null;
};

export type CoachCodeViewStatus = {
  /** False when the current coach code was set before it could be viewed. */
  viewable?: boolean;
  viewedAtMs?: number | null;
  viewedByName?: string | null;
};

export type StaffCodesStatus = {
  coach: StaffCodeSlotStatus & CoachCodeViewStatus;
  admin: StaffCodeSlotStatus;
};

const callManageStaffCodes = async <TResponse>(payload: Record<string, unknown>): Promise<TResponse> => {
  const handles = resolveHandles();
  const app = handles?.app;
  if (!app) {
    throw new Error("Firebase Is Not Available Right Now.");
  }
  try {
    const call = httpsCallable<Record<string, unknown>, TResponse>(
      getFunctions(app),
      "manageStaffCodes"
    );
    return (await call(payload)).data;
  } catch (err: any) {
    const code = typeof err?.code === "string" ? err.code : "functions/unknown";
    const serverWorded =
      code === "functions/permission-denied" ||
      code === "functions/invalid-argument" ||
      code === "functions/failed-precondition";
    if (serverWorded && err?.message) {
      throw new Error(err.message);
    }
    if (
      code === "functions/internal" &&
      typeof navigator !== "undefined" &&
      navigator.onLine === false
    ) {
      throw new Error(COACH_SIGN_IN_OFFLINE);
    }
    throw new Error(
      COACH_SIGN_IN_MESSAGES[code] || "Could Not Reach Sign-In Code Settings. Try Again In A Moment."
    );
  }
};

export async function getStaffCodesStatus(): Promise<StaffCodesStatus> {
  const data = await callManageStaffCodes<{ status: StaffCodesStatus }>({ action: "status" });
  return data.status;
}

/** Admin only. The code is returned once; do not store it anywhere. */
export async function viewCoachCode(): Promise<{ coachCode: string; status: StaffCodesStatus }> {
  return callManageStaffCodes<{ coachCode: string; status: StaffCodesStatus }>({
    action: "viewCoach",
  });
}

export async function updateStaffCodes(options: {
  coachCode?: string;
  adminCode?: string;
}): Promise<{ updated: { coach: boolean; admin: boolean }; status: StaffCodesStatus }> {
  return callManageStaffCodes<{
    updated: { coach: boolean; admin: boolean };
    status: StaffCodesStatus;
  }>({
    action: "update",
    ...(options.coachCode ? { coachCode: options.coachCode } : {}),
    ...(options.adminCode ? { adminCode: options.adminCode } : {}),
  });
}


export type Lift = "bench" | "squat" | "deadlift";
type Week = 1 | 2 | 3;

export type SessionSet = {
  pct: number;
  weight: number;
  reps: number;
  status?: "S" | "F";
  actualReps?: number | null;
};
export type SessionPayload = {
  lift: Lift;
  week: Week;
  cycle: number;
  team?: Team;
  unit: Unit;
  tm: number;
  warmups: SessionSet[];
  work: SessionSet[];
  amrap: { weight: number; reps: number };
  est1rm: number;
  note?: string;
  pr?: boolean;
};

export type SessionRecord = SessionPayload & {
  id?: string;
  uid?: string;
  createdAt?: number | null;
  source?: "remote" | "local";
  type?: "remax";
};

const SESSION_KEY = "pl.sessions.v1";

const readLocalSessions = (): SessionRecord[] => {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as SessionRecord[];
  } catch (err) {
    console.warn("Failed to read local sessions", err);
  }
  return [];
};

const writeLocalSessions = (rows: SessionRecord[]) => {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(rows));
  } catch (err) {
    console.warn("Failed to write local sessions", err);
  }
};

const persistLocalSession = (session: SessionRecord) => {
  const rows = readLocalSessions();
  rows.push(session);
  writeLocalSessions(rows);
};



const normalizeSetList = (value: any): SessionSet[] => {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const pct = Number(item?.pct);
    const weight = Number(item?.weight);
    const reps = Number(item?.reps);
    const status =
      item?.status === "S" || item?.status === "F" ? (item.status as "S" | "F") : undefined;
    const rawActual =
      typeof item?.actualReps === "number"
        ? item.actualReps
        : typeof item?.actualReps === "string"
        ? Number(item.actualReps)
        : undefined;
    const actualReps =
      status === "F" && Number.isFinite(rawActual) && (rawActual as number) >= 0
        ? Number(rawActual)
        : undefined;
    return {
      pct: Number.isFinite(pct) ? pct : 0,
      weight: Number.isFinite(weight) ? weight : 0,
      reps: Number.isFinite(reps) ? reps : 0,
      status,
      actualReps,
    };
  });
};

export const normalizeSession = (
  raw: any,
  overrides: Partial<SessionRecord> = {}
): SessionRecord => {
  const createdAt = toMillis(raw?.createdAt) || Date.now();
  const rawCycle = Number(raw?.cycle);
  const cycle = Number.isFinite(rawCycle) && rawCycle >= 1 ? Math.floor(rawCycle) : 1;
  const overrideTeam = normalizeTeam((overrides as any)?.team);
  const resolvedTeam = normalizeTeam(raw?.team) ?? overrideTeam;
  return {
    lift: raw.lift,
    week: raw.week,
    cycle,
    unit: raw.unit,
    tm: raw.tm,
    warmups: normalizeSetList(raw.warmups),
    work: normalizeSetList(raw.work),
    amrap: raw.amrap || { weight: 0, reps: 0 },
    est1rm: raw.est1rm ?? 0,
    note: raw.note || "",
    pr: !!raw.pr,
    createdAt,
    ...(raw.type === "remax" ? { type: "remax" as const } : {}),
    ...overrides,
    team: resolvedTeam,
  };
};

// The three lift charts use the same time-ordered window. Fetch and normalize
// it once, then filter independently for the caller's team(s) and lift.
const sessionReads = createReadCache<SessionRecord[]>();

function invalidateSessionReads(uid: string) {
  sessionReads.invalidatePrefix(`${uid}/`);
}

function readSessionWindow(database: Firestore, uid: string, count: number, ttlMs = 0) {
  const viewer = resolveHandles()?.auth?.currentUser;
  return sessionReads.read(viewer, `${uid}/${count}`, async () => {
    const col = collection(database, "athletes", uid, "sessions");
    const snap = await getDocs(query(col, orderBy("createdAt", "desc"), limit(count)));
    return snap.docs.map((row) => normalizeSession(row.data(), { id: row.id, uid, source: "remote" }));
  }, ttlMs);
}

export async function saveSession(
  payload: SessionPayload,
  targetUid?: string,
  options?: { requireRemote?: boolean }
): Promise<{ source: "remote" | "local" }> {
  const requireRemote = options?.requireRemote === true;
  const resolvedTeam =
    normalizeTeam(payload.team) ??
    (typeof window !== "undefined" ? normalizeTeam(getStoredTeamSelection()) : undefined);
  const basePayload = {
    ...payload,
    team: resolvedTeam,
  };
  const base = normalizeSession(basePayload, {
    createdAt: Date.now(),
    source: "local",
  });

  const handles = resolveHandles();
  const database = handles?.db;

  if (targetUid) {
    if (!database) {
      throw new Error("Firebase is not available for coach session save.");
    }
    const col = collection(database, "athletes", targetUid, "sessions");
    await addDoc(col, {
      ...basePayload,
      createdAt: serverTimestamp(),
    });
    invalidateSessionReads(targetUid);
    return { source: "remote" };
  }

  let uid: string | null = null;
  try {
    uid = await getUid();
  } catch (err) {
    console.warn("saveSession getUid failed", err);
  }

  if (!uid || !database) {
    if (requireRemote) {
      throw new Error("Firebase is not available to sync this session right now.");
    }
    persistLocalSession({ ...base, uid: uid ?? LOCAL_UID });
    return { source: "local" };
  }

  const col = collection(database, "athletes", uid, "sessions");
  await addDoc(col, {
    ...basePayload,
    createdAt: serverTimestamp(),
  });
  invalidateSessionReads(uid);

  return { source: "remote" };
}

export async function saveRemaxEvent(
  lift: Lift,
  tm: number,
  est1rm: number,
  unit: Unit,
  team?: Team,
  targetUid?: string,
  amrapWeight?: number,
  amrapReps?: number
): Promise<void> {
  const handles = resolveHandles();
  const database = handles?.db;

  const resolvedTeam = normalizeTeam(team) ?? (typeof window !== "undefined" ? normalizeTeam(getStoredTeamSelection()) : undefined);

  const payload = {
    type: "remax",
    lift,
    week: 1,
    cycle: 1,
    unit,
    tm,
    est1rm,
    warmups: [],
    work: [],
    amrap: { weight: amrapWeight ?? 0, reps: amrapReps ?? 0 },
    note: "",
    pr: false,
    ...(resolvedTeam ? { team: resolvedTeam } : {}),
    createdAt: serverTimestamp(),
  };

  if (targetUid) {
    if (!database) return;
    const col = collection(database, "athletes", targetUid, "sessions");
    await addDoc(col, payload);
    invalidateSessionReads(targetUid);
    return;
  }

  let uid: string | null = null;
  try { uid = await getUid(); } catch { /* offline */ }

  if (!uid || !database) {
    // Store locally so the athlete's own history still shows it
    persistLocalSession(
      normalizeSession({ ...payload, createdAt: Date.now() }, { source: "local", uid: uid ?? LOCAL_UID })
    );
    return;
  }

  const col = collection(database, "athletes", uid, "sessions");
  await addDoc(col, payload);
  invalidateSessionReads(uid);
}

// One team, or several for "All time" views (see historyTeams).
type SessionTeamFilter = Team | Team[];

const toTeamFilter = (team?: SessionTeamFilter): Team[] | undefined => {
  const list = (Array.isArray(team) ? team : team ? [team] : [])
    .map((entry) => normalizeTeam(entry))
    .filter((entry): entry is Team => Boolean(entry));
  return list.length ? list : undefined;
};

const inTeamFilter = (sessionTeam: Team | undefined, filter: Team[] | undefined): boolean =>
  !filter || !sessionTeam || filter.includes(sessionTeam);

/**
 * The teams whose lifts make up an athlete's full history on `team`: the team
 * itself plus any team they graduated from or left. Without this, lifts logged
 * for a team an athlete is no longer on would have no screen to appear on.
 */
export function historyTeams(
  source: { inactiveTeams?: InactiveTeamMap } | null | undefined,
  team: Team | undefined
): SessionTeamFilter | undefined {
  const gone = Object.keys(source?.inactiveTeams ?? {}) as Team[];
  if (!team || gone.length === 0) return team;
  return Array.from(new Set([team, ...gone]));
}

export async function recentSessions(
  lift: Lift,
  count = 10,
  targetUid?: string,
  team?: SessionTeamFilter
): Promise<SessionRecord[]> {
  const handles = resolveHandles();
  const database = handles?.db;
  const teamFilter = toTeamFilter(team);
  // Only the chart window survives a completed read. Same-day checks,
  // personal records and workout progression always ask for current data.
  const readLift = async (db: Firestore, uid: string) => {
    const rows = await readSessionWindow(db, uid, Math.max(count * 3, 25), count === 50 ? 15_000 : 0);
    return rows.filter((row) => row.lift === lift && inTeamFilter(row.team, teamFilter));
  };

  if (targetUid) {
    if (!database) return [];
    try {
      const remote = await readLift(database, targetUid);
      return remote.slice(0, count);
    } catch (err) {
      console.warn("recentSessions coach query failed", err);
      return [];
    }
  }

  const local = readLocalSessions()
    .filter((s) => s.lift === lift)
    .filter((s) => inTeamFilter(s.team, teamFilter));
  const localSorted = local
    .map((s) =>
      normalizeSession(s, { source: "local", uid: s.uid ?? LOCAL_UID })
    )
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  let uid: string | null = null;
  try {
    uid = await getUid();
  } catch (err) {
    console.warn("recentSessions getUid failed", err);
  }

  if (!uid || !database) {
    return localSorted.slice(0, count);
  }

  try {
    const remote = await readLift(database, uid);

    const combined = [...remote, ...localSorted];
    combined.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return combined.slice(0, count);
  } catch (err) {
    console.warn("recentSessions query failed", err);
    return localSorted.slice(0, count);
  }
}

export async function bestEst1RM(
  lift: Lift,
  sample = 10,
  targetUid?: string,
  team?: Team
): Promise<number> {
  const rows = await recentSessions(lift, sample, targetUid, team);
  const ests = rows
    .map((r) => (typeof r.est1rm === "number" ? r.est1rm : Number(r.est1rm)))
    .filter((v): v is number => typeof v === "number" && !Number.isNaN(v));
  if (!ests.length) return 0;
  return Math.max(...ests);
}

export type AthleteCodeStatus = "ok" | "taken" | "unavailable";

export async function ensureAthleteCode(
  uid: string,
  code: string,
  previous?: string | null
): Promise<AthleteCodeStatus> {
  const trimmed = (code ?? "").trim();
  if (!trimmed) return "unavailable";

  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return "ok";

  const newRef = doc(database, "athleteCodes", trimmed);
  const shouldClearPrevious = previous && previous !== trimmed;
  const prevRef =
    shouldClearPrevious && previous
      ? doc(database, "athleteCodes", previous)
      : null;

  try {
    await runTransaction(database, async (tx) => {
      const existing = await tx.get(newRef);
      let prevSnap: DocumentSnapshot | null = null;
      if (prevRef) {
        prevSnap = await tx.get(prevRef);
      }

      if (existing.exists()) {
        const owner = existing.data()?.uid;
        if (owner && owner !== uid) {
          throw new Error("TAKEN");
        }
      }

      tx.set(newRef, { uid, updatedAt: serverTimestamp() });

      if (prevRef && prevSnap?.exists()) {
        const owner = prevSnap.data()?.uid;
        if (owner === uid) {
          tx.delete(prevRef);
        }
      }
    });
    return "ok";
  } catch (err: any) {
    if (err?.message === "TAKEN") return "taken";
    console.warn("ensureAthleteCode transaction failed", err);
    return "unavailable";
  }
}

const generateCodeCandidate = (): string => {
  const value = Math.floor(Math.random() * 9000) + 1000;
  return String(value);
};

export type AssignAthleteAccessCodeResult = {
  status: AthleteCodeStatus;
  code: string;
  source: "remote" | "local";
};

export async function assignAthleteAccessCode(
  targetUid: string,
  code: string
): Promise<AssignAthleteAccessCodeResult> {
  const trimmed = (code ?? "").trim();
  if (!/^\d{4}$/.test(trimmed)) {
    return { status: "unavailable", code: trimmed, source: "remote" };
  }

  let profile = await loadProfileRemote(targetUid);
  if (!profile) {
    profile = {
      uid: targetUid,
      firstName: "",
      lastName: "",
      unit: "lb",
      team: undefined,
      tm: {},
      oneRm: {},
      accessCode: null,
      equipment: defaultEquipment(),
    };
  }

  const normalized: Profile = {
    ...profile,
    accessCode: trimmed,
    tm: profile.tm ?? {},
    oneRm: profile.oneRm ?? {},
    equipment: profile.equipment ?? defaultEquipment(),
  };

  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    return { status: "unavailable", code: trimmed, source: "remote" };
  }

  const status = await ensureAthleteCode(targetUid, trimmed, profile.accessCode ?? null);
  if (status === "taken") {
    return { status, code: trimmed, source: "remote" };
  }
  if (status !== "ok") {
    return { status, code: trimmed, source: "remote" };
  }

  try {
    await saveProfile(normalized, { requireRemote: true });
    return { status: "ok", code: trimmed, source: "remote" };
  } catch (err) {
    console.warn("Failed to sync access code to Firestore.", err);
    return { status: "unavailable", code: trimmed, source: "remote" };
  }
}

export async function regenerateAthleteCode(targetUid: string): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = generateCodeCandidate();
    const result = await assignAthleteAccessCode(targetUid, candidate);
    if (result.status === "ok") {
      return result.code;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Could not reserve a unique code. Try again.");
}

export type DeleteAthleteResult = {
  status: "ok" | "partial";
  warnings: string[];
};

export async function deleteAthlete(uid: string): Promise<DeleteAthleteResult> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    throw new Error("Firebase is required to delete athletes.");
  }

  const auth = handles?.auth;
  const warnings: string[] = [];
  let profile: Profile | null = null;
  try {
    profile = await loadProfileRemote(uid);
  } catch (err) {
    warnings.push("profile lookup");
    console.warn("Failed to load profile before deletion", err);
  }
  const sessionsCol = collection(database, "athletes", uid, "sessions");
  let sessionRefs: DocumentReference[] = [];

  try {
    const snap = await getDocs(sessionsCol);
    sessionRefs = snap.docs.map((docSnap) => docSnap.ref);
  } catch (err) {
    console.warn("Failed to list sessions before deleting athlete", err);
    warnings.push("sessions lookup");
  }

  if (sessionRefs.length) {
    const chunkSize = 400;
    for (let i = 0; i < sessionRefs.length; i += chunkSize) {
      const batch = writeBatch(database);
      sessionRefs.slice(i, i + chunkSize).forEach((ref) => batch.delete(ref));
      try {
        await batch.commit();
      } catch (err) {
        console.warn("Failed to delete some athlete sessions", err);
        warnings.push("sessions");
        break;
      }
    }
  }

  const accessCodes = new Set<string>();
  if (profile?.accessCode) {
    accessCodes.add(profile.accessCode);
  } else {
    try {
      const codeSnap = await getDocs(
        query(collection(database, "athleteCodes"), where("uid", "==", uid))
      );
      codeSnap.forEach((docSnap) => accessCodes.add(docSnap.id));
    } catch (err) {
      console.warn("Failed to query athlete code mapping for deletion", err);
      warnings.push("access codes lookup");
    }
  }

  try {
    await deleteDoc(profRef(database, uid));
    invalidateProfile(uid);
    invalidateSessionReads(uid);
  } catch (err) {
    console.warn("Failed to delete athlete profile", err);
    throw err;
  }

  if (accessCodes.size) {
    const codeBatch = writeBatch(database);
    accessCodes.forEach((code) =>
      codeBatch.delete(doc(database, "athleteCodes", code))
    );
    try {
      await codeBatch.commit();
    } catch (err) {
      console.warn("Failed to remove athlete codes", err);
      warnings.push("access codes");
    }
  }

  try {
    await deleteDoc(roleRef(database, uid));
  } catch (err) {
    console.warn(`Failed to remove role mapping for ${uid}`, err);
    warnings.push("role mapping");
  }

  if (auth?.currentUser?.uid === uid) {
    return {
      status: warnings.length ? "partial" : "ok",
      warnings,
    };
  }

  try {
    const queueRef = doc(collection(database, AUTH_DELETE_QUEUE_COLLECTION), uid);
    await setDoc(
      queueRef,
      {
        uid,
        status: "pending",
        requestedAt: serverTimestamp(),
        requestedBy: auth?.currentUser?.uid ?? null,
      },
      { merge: true }
    );
  } catch (err) {
    console.warn(`Failed to queue auth deletion for ${uid}`, err);
    warnings.push("auth deletion");
  }

  return {
    status: warnings.length ? "partial" : "ok",
    warnings,
  };
}

export async function fetchAthleteSessions(
  uid: string,
  count = 12,
  team?: SessionTeamFilter
): Promise<SessionRecord[]> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return [];
  const teamFilter = toTeamFilter(team);
  try {
    // Home and roster share one short-lived activity summary per athlete.
    const rows = await readSessionWindow(database, uid, Math.max(count, 1), count === 12 || count === 150 ? 15_000 : 0);
    return rows.filter((session) => inTeamFilter(session.team, teamFilter));
  } catch (err) {
    return [];
  }
}

/**
 * Batch-fetch the most recent session timestamp for every athlete in a single
 * collectionGroup query instead of one query per athlete (N+1).
 * Returns a map of athleteUid → createdAt (ms).
 */
export async function fetchLastWorkoutDates(
  team?: Team
): Promise<Record<string, number>> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return {};

  const teamFilter = team ? normalizeTeam(team) : undefined;

  try {
    const cg = collectionGroup(database, "sessions");
    const q = teamFilter
      ? query(cg, where("team", "==", teamFilter), orderBy("createdAt", "desc"))
      : query(cg, orderBy("createdAt", "desc"));
    const snap = await getDocs(q);

    const result: Record<string, number> = {};
    for (const docSnap of snap.docs) {
      // Path: athletes/{uid}/sessions/{sessionId}
      const parts = docSnap.ref.path.split("/");
      const uid = parts[1] ?? "";
      if (!uid || result[uid]) continue; // Keep only the most recent per athlete
      const ts = toMillis(docSnap.data()?.createdAt);
      if (ts) result[uid] = ts;
    }
    return result;
  } catch (err) {
    console.warn("fetchLastWorkoutDates failed", err);
    return {};
  }
}

/**
 * Fetch the most recent attendance check-in/review timestamp per athlete for a team.
 * Returns a map of athleteUid -> timestamp (ms).
 */
export async function fetchLastAttendanceCheckinDates(
  team?: Team
): Promise<Record<string, number>> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return {};

  const teamFilter = team ? normalizeTeam(team) : undefined;
  if (!teamFilter) return {};

  try {
    const col = collection(database, ATTENDANCE_CHECKINS_COLLECTION);
    const snap = await getDocs(query(col, where("team", "==", teamFilter)));
    const result: Record<string, number> = {};

    snap.forEach((docSnap) => {
      const data = docSnap.data();
      const uid = typeof data?.uid === "string" ? data.uid : "";
      if (!uid) return;

      const ts = toMillis(data?.submittedAt);
      if (!ts) return;

      if (!result[uid] || ts > result[uid]) {
        result[uid] = ts;
      }
    });

    return result;
  } catch (err) {
    console.warn("fetchLastAttendanceCheckinDates failed", err);
    return {};
  }
}

export async function updateSession(
  uid: string,
  sessionId: string,
  updates: Partial<SessionPayload>
): Promise<void> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) throw new Error("Firebase is required to update sessions.");

  const ref = doc(database, "athletes", uid, "sessions", sessionId);
  await updateDoc(ref, {
    ...updates,
    updatedAt: serverTimestamp(),
  });
  invalidateSessionReads(uid);
}

export async function deleteSession(uid: string, sessionId: string): Promise<void> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) throw new Error("Firebase is required to delete sessions.");
  const ref = doc(database, "athletes", uid, "sessions", sessionId);
  await deleteDoc(ref);
  invalidateSessionReads(uid);
}

// ---- Real-time Session Subscriptions ----

export type SessionListener = (sessions: SessionRecord[]) => void;

/**
 * Subscribe to real-time session updates for a specific athlete.
 * Returns an unsubscribe function.
 */
export function subscribeToAthleteSessions(
  uid: string,
  listener: SessionListener,
  options?: { count?: number; team?: Team }
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;
  const count = options?.count ?? 20;
  const teamFilter = options?.team ? normalizeTeam(options.team) : undefined;

  if (!database) {
    // No Firebase - return empty and noop unsubscribe
    listener([]);
    return () => {};
  }

  const col = collection(database, "athletes", uid, "sessions");
  const q = query(col, orderBy("createdAt", "desc"), limit(Math.max(count, 1)));

  return onSnapshot(
    q,
    (snapshot) => {
      const sessions = snapshot.docs
        .map((docSnap) =>
          normalizeSession(docSnap.data(), {
            id: docSnap.id,
            uid,
            source: "remote",
          })
        )
        .filter((session) =>
          teamFilter ? session.team === teamFilter || !session.team : true
        );
      listener(sessions);
    },
    (error) => {
      console.warn("subscribeToAthleteSessions error:", error);
      listener([]);
    }
  );
}

/**
 * Subscribe to real-time session updates across all athletes on a team.
 * Returns an unsubscribe function.
 */
export function subscribeToTeamSessions(
  team: Team,
  listener: (sessions: Array<SessionRecord & { athleteId: string }>) => void,
  options?: { count?: number; since?: number }
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;
  const maxCount = options?.count ?? 50;
  const sinceTime = options?.since ?? Date.now() - 24 * 60 * 60 * 1000; // Default: last 24 hours

  if (!database) {
    listener([]);
    return () => {};
  }

  // Use collectionGroup to query all sessions subcollections
  const cg = collectionGroup(database, "sessions");
  const q = query(
    cg,
    where("team", "==", team),
    orderBy("createdAt", "desc"),
    limit(maxCount)
  );

  let initial = true;
  return onSnapshot(
    q,
    (snapshot) => {
      // The initial feed is historical. Subsequent changes also invalidate
      // summaries when a different device recorded the workout.
      if (!initial) {
        for (const change of snapshot.docChanges()) {
          const uid = change.doc.ref.parent.parent?.id;
          if (uid) invalidateSessionReads(uid);
        }
      }
      initial = false;
      const sessions = snapshot.docs
        .map((docSnap) => {
          // Extract athlete UID from the document path: athletes/{uid}/sessions/{sessionId}
          const pathParts = docSnap.ref.path.split("/");
          const athleteId = pathParts[1] ?? "";
          const data = docSnap.data();
          const createdAt = toMillis(data?.createdAt) || 0;
          
          // Filter by time
          if (createdAt < sinceTime) return null;
          
          return {
            ...normalizeSession(data, {
              id: docSnap.id,
              uid: athleteId,
              source: "remote" as const,
            }),
            athleteId,
          };
        })
        .filter((s): s is SessionRecord & { athleteId: string } => s !== null);
      
      listener(sessions);
    },
    (error) => {
      console.warn("subscribeToTeamSessions error:", error);
      listener([]);
    }
  );
}

/**
 * Subscribe to a single athlete's profile for real-time updates.
 * Useful for athletes to see coach-made changes instantly.
 */
export function subscribeToProfile(
  uid: string,
  listener: (profile: Profile | null) => void
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;

  if (!database) {
    listener(null);
    return () => {};
  }

  const ref = profRef(database, uid);

  return onSnapshot(
    ref,
    (snapshot) => {
      if (!snapshot.exists()) {
        listener(null);
        return;
      }
      const profile = normalizeProfileData(snapshot.data(), uid);
      listener(profile);
    },
    (error) => {
      console.warn("subscribeToProfile error:", error);
      listener(null);
    }
  );
}

// ---- Sync local sessions to Firebase ----

/**
 * Sync any orphaned local sessions to Firebase.
 * Call this on app startup when Firebase is available.
 * Returns the number of sessions synced.
 */
export async function syncLocalSessionsToFirebase(): Promise<number> {
  const handles = resolveHandles();
  const database = handles?.db;
  
  if (!database) return 0;
  
  let uid: string | null = null;
  try {
    uid = await getUid();
  } catch {
    return 0;
  }
  
  if (!uid || uid === LOCAL_UID) return 0;
  
  const localSessions = readLocalSessions();
  if (!localSessions.length) return 0;
  
  const col = collection(database, "athletes", uid, "sessions");
  let synced = 0;
  
  for (const session of localSessions) {
    try {
      const { id, uid: sessionUid, source, createdAt, ...payload } = session;
      await addDoc(col, {
        ...payload,
        createdAt: serverTimestamp(),
        syncedFrom: "local",
        originalCreatedAt: createdAt,
      });
      invalidateSessionReads(uid);
      synced++;
    } catch (err) {
      console.warn("Failed to sync local session:", err);
    }
  }
  
  // Clear local sessions after successful sync
  if (synced > 0) {
    writeLocalSessions([]);
    console.log(`Synced ${synced} local sessions to Firebase`);
  }
  
  return synced;
}

export async function fetchTeamProfiles(
  team: Team,
  options?: { excludeRoles?: string[]; includeInactive?: boolean }
): Promise<Profile[]> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) return [];
  
  const cg = collectionGroup(database, "profile");
  const snap = await getDocs(cg);
  
  const profiles: Profile[] = [];
  snap.forEach((docSnap) => {
    const data = docSnap.data();
    const uid = data.uid || docSnap.ref.path.split("/")[1];
    const storedTeam = normalizeTeam(data.team);
    const storedAnchor = normalizeTeam(data.teamAnchor ?? data.team);
    const storedTeamData = normalizeTeamTrainingMap(data.teamData);
    const teamDataTeams = Object.keys(storedTeamData)
      .map((entry) => normalizeTeam(entry))
      .filter((entry): entry is Team => Boolean(entry));
    const inactiveTeams = normalizeInactiveTeams(data.inactiveTeams);
    const storedScopes = mergeTeamScopes(
      sanitizeTeamScopeArray(data.teamScopes),
      storedAnchor,
      storedTeam,
      teamDataTeams
    );
    const active = applyTeamStatus(
      {
        team: storedTeam,
        teamAnchor: storedAnchor,
        teamScopes: storedScopes,
        teamData: storedTeamData,
      },
      inactiveTeams,
      { forRoster: true }
    );
    const inactiveHere = Boolean(inactiveTeams[team]);
    if (inactiveHere && !options?.includeInactive) return;
    // Graduated and left athletes keep the team they were on, for coaches who
    // open their history; everyone else is where the season put them.
    const membership = inactiveHere
      ? {
          team: storedTeam,
          teamAnchor: storedAnchor,
          teamScopes: storedScopes,
          teamData: storedTeamData,
        }
      : active;
    const pTeam = membership.team;
    const pTeamAnchor = membership.teamAnchor;
    const teamScopes = membership.teamScopes;
    const teamData = membership.teamData;
    const inRequestedTeam = inactiveHere || teamScopes.includes(team);

    if (!inRequestedTeam) return;

    const activeState = teamData[team];
    const legacyTm = normalizeLiftMap(data.tm);
    const legacyOneRm = normalizeLiftMap(data.oneRm);
    const legacyLiftWeeks = normalizeLiftWeekMap(data.liftWeeks);
    const legacyLiftCycles = normalizeLiftCycleMap(data.liftCycles);
    const tm =
      activeState?.tm && Object.keys(activeState.tm).length
        ? activeState.tm
        : legacyTm;
    const oneRm =
      activeState?.oneRm && Object.keys(activeState.oneRm).length
        ? activeState.oneRm
        : legacyOneRm;
    const liftWeeks =
      activeState?.liftWeeks && Object.keys(activeState.liftWeeks).length
        ? activeState.liftWeeks
        : legacyLiftWeeks;
    const liftCycles =
      activeState?.liftCycles && Object.keys(activeState.liftCycles).length
        ? activeState.liftCycles
        : legacyLiftCycles;

    profiles.push({
      uid,
      firstName: data.firstName || "",
      lastName: data.lastName || "",
      unit: (data.unit as Unit) || "lb",
      createdAt: toMillis(data.createdAt) || undefined,
      updatedAt: toMillis(data.updatedAt) || undefined,
      updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
      team: pTeamAnchor ?? pTeam ?? team,
      teamAnchor: pTeamAnchor ?? pTeam ?? team,
      teamScopes,
      teamData,
      tm,
      oneRm,
      accessCode: data.accessCode,
      equipment: normalizeEquipment(data.equipment as EquipmentSettings | undefined),
      currentWeek: activeState?.currentWeek ?? normalizeWeek(data.currentWeek) ?? 1,
      currentCycle: activeState?.currentCycle ?? normalizeCycle(data.currentCycle) ?? 1,
      liftWeeks: Object.keys(liftWeeks).length ? liftWeeks : undefined,
      liftCycles: Object.keys(liftCycles).length ? liftCycles : undefined,
    } as Profile);
  });

  if (options?.excludeRoles?.length) {
    const filtered = await Promise.all(
      profiles.map(async (p) => {
        try {
          const roleSnap = await getDoc(roleRef(database, p.uid));
          const roles = roleSnap.exists() ? normalizeRoles(roleSnap.data()) : [];
          const hasExcluded = options.excludeRoles!.some((r) => roles.includes(r));
          return hasExcluded ? null : p;
        } catch (err) {
          console.warn(`Failed to check roles for ${p.uid}`, err);
          return p;
        }
      })
    );
    return filtered.filter((p): p is Profile => p !== null);
  }

  return profiles;
}
