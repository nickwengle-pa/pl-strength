export type Unit = "lb" | "kg";
export type Sport = "football" | "basketball";
export type Program = "boys" | "girls" | "coed";
export type Level = "varsity" | "juniorHigh";

export type Team =
  | "football-varsity"
  | "football-junior-high"
  | "girls-basketball-varsity"
  | "girls-basketball-junior-high"
  | "boys-basketball-varsity"
  | "boys-basketball-junior-high";

export type TeamDefinition = {
  id: Team;
  label: string;
  shortLabel: string;
  sport: Sport;
  program: Program;
  level: Level;
  legacy?: string[];
};

export const TEAM_DEFINITIONS: TeamDefinition[] = [
  {
    id: "football-varsity",
    label: "Football - Varsity",
    shortLabel: "Football Varsity",
    sport: "football",
    program: "coed",
    level: "varsity",
    legacy: ["varsity", "football varsity", "fb varsity"],
  },
  {
    id: "football-junior-high",
    label: "Football - Junior High",
    shortLabel: "Football JH",
    sport: "football",
    program: "coed",
    level: "juniorHigh",
    legacy: ["jh", "junior high", "football jh"],
  },
  {
    id: "girls-basketball-varsity",
    label: "Girls Basketball - Varsity",
    shortLabel: "Girls BB Varsity",
    sport: "basketball",
    program: "girls",
    level: "varsity",
    legacy: ["girls basketball varsity", "girls bball varsity"],
  },
  {
    id: "girls-basketball-junior-high",
    label: "Girls Basketball - Junior High",
    shortLabel: "Girls BB JH",
    sport: "basketball",
    program: "girls",
    level: "juniorHigh",
    legacy: ["girls basketball junior high", "girls bball jh"],
  },
  {
    id: "boys-basketball-varsity",
    label: "Boys Basketball - Varsity",
    shortLabel: "Boys BB Varsity",
    sport: "basketball",
    program: "boys",
    level: "varsity",
    legacy: ["boys basketball varsity", "boys bball varsity"],
  },
  {
    id: "boys-basketball-junior-high",
    label: "Boys Basketball - Junior High",
    shortLabel: "Boys BB JH",
    sport: "basketball",
    program: "boys",
    level: "juniorHigh",
    legacy: ["boys basketball junior high", "boys bball jh"],
  },
];

const TEAM_LOOKUP: Record<string, Team> = TEAM_DEFINITIONS.reduce(
  (acc, definition) => {
    acc[definition.id.toLowerCase()] = definition.id;
    definition.legacy?.forEach((alias) => {
      acc[alias.toLowerCase()] = definition.id;
    });
    return acc;
  },
  {} as Record<string, Team>
);

export function normalizeTeam(value: unknown): Team | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase();
  if (!key) return undefined;
  return TEAM_LOOKUP[key];
}

export function getTeamDefinition(team?: Team | string | null): TeamDefinition | undefined {
  if (!team) return undefined;
  const key = typeof team === "string" ? normalizeTeam(team) : team;
  if (!key) return undefined;
  return TEAM_DEFINITIONS.find((definition) => definition.id === key);
}

export function formatTeamLabel(team?: Team | string | null, fallback = "Not Set"): string {
  if (!team) return fallback;
  const definition = getTeamDefinition(team);
  if (definition) {
    return definition.label;
  }
  if (typeof team === "string" && team.trim()) {
    return team;
  }
  return fallback;
}

export function getTeamGroup(team?: Team | string | null): TeamDefinition[] {
  const definition = getTeamDefinition(team);
  if (!definition) {
    return TEAM_DEFINITIONS.filter(
      (candidate) => candidate.sport === "football" && candidate.program === "coed"
    );
  }
  return TEAM_DEFINITIONS.filter(
    (candidate) =>
      candidate.sport === definition.sport && candidate.program === definition.program
  );
}

export function getTeamGroupIds(team?: Team | string | null): Team[] {
  const group = getTeamGroup(team);
  return (group.length ? group : TEAM_DEFINITIONS).map((definition) => definition.id);
}

export const DEFAULT_TEAM_SCOPE: Team[] = getTeamGroupIds("football-varsity");

const TEAM_SCOPES_STORAGE_KEY = "pl-strength-team-scopes";

export function getStoredTeamSelection(): Team | "" {
  if (typeof window === "undefined") return "";
  try {
    const stored = window.localStorage.getItem("pl-strength-team");
    const normalized = normalizeTeam(stored ?? undefined);
    return normalized ?? "";
  } catch {
    return "";
  }
}

export function setStoredTeamSelection(team: Team | ""): void {
  if (typeof window === "undefined") return;
  if (team) {
    window.localStorage.setItem("pl-strength-team", team);
  } else {
    window.localStorage.removeItem("pl-strength-team");
  }
  window.dispatchEvent(
    new CustomEvent<Team | null>("pl-team-change", { detail: team || null })
  );
}

export function resolveTeamScopes(team?: Team | string | null): Team[] {
  const scopes = getTeamGroupIds(team);
  return scopes.length ? scopes : DEFAULT_TEAM_SCOPE;
}

export function getStoredTeamScopes(): Team[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(TEAM_SCOPES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((value) => normalizeTeam(value) ?? null)
      .filter((value): value is Team => Boolean(value));
  } catch {
    return [];
  }
}

export function setStoredTeamScopes(scopes: Team[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TEAM_SCOPES_STORAGE_KEY, JSON.stringify(scopes));
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(
    new CustomEvent<Team[]>("pl-team-scopes-change", { detail: scopes })
  );
}
