// The season list (config/seasons) as React state, shared by every screen
// through one Firestore listener, plus the "This season | All time" choice.
import { useCallback, useEffect, useMemo, useState } from "react";
import { fb, type Team } from "./db";
import { subscribeSeasons, type SeasonEntry, type SeasonsConfig } from "./season";

const EMPTY: SeasonsConfig = { teams: {} };

let current: SeasonsConfig = EMPTY;
let ready = false;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

const emit = () => listeners.forEach((listener) => listener());

const start = () => {
  const database = fb.db;
  if (!database || stop) return;
  stop = subscribeSeasons(
    database,
    (config) => {
      current = config;
      ready = true;
      emit();
    },
    () => {
      // Signed out, or offline with nothing cached: behave as "no seasons".
      current = EMPTY;
      ready = true;
      emit();
    }
  );
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
    if (!listeners.size && stop) {
      // Every screen that listens is behind sign-in, so the listener never
      // outlives a session.
      stop();
      stop = null;
      ready = false;
      current = EMPTY;
    }
  };
};

/** Every team's season. `ready` is false until the first answer arrives. */
export function useSeasons(): { seasons: SeasonsConfig; ready: boolean } {
  const [, bump] = useState(0);
  useEffect(() => subscribe(() => bump((value) => value + 1)), []);
  return { seasons: current, ready };
}

/** The season a team is in, or null when it has never started one. */
export function useTeamSeason(team?: Team | "" | null): SeasonEntry | null {
  const { seasons } = useSeasons();
  return (team && seasons.teams[team]) || null;
}

export type SeasonView = "season" | "all";

const VIEW_KEY = "pl.seasonView";

const readView = (): SeasonView => {
  try {
    return localStorage.getItem(VIEW_KEY) === "all" ? "all" : "season";
  } catch (_) {
    return "season";
  }
};

/**
 * "This season" or "All time" for a team's history screens. The choice is
 * remembered on the device. A team that never started a season has no switch
 * and always shows everything.
 */
export function useSeasonView(team?: Team | "" | null, initial?: SeasonView) {
  const season = useTeamSeason(team);
  const [view, setViewState] = useState<SeasonView>(() => initial ?? readView());
  const setView = useCallback((next: SeasonView) => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch (_) {
      /* private mode: the choice just is not remembered */
    }
  }, []);
  const sinceMs = season && view === "season" ? season.startMs : null;
  return useMemo(
    () => ({ season, view: season ? view : ("all" as SeasonView), setView, sinceMs }),
    [season, view, setView, sinceMs]
  );
}

/** Keep the entries logged since the season began (all of them when sinceMs is null). */
export function sinceSeason<T>(
  items: T[],
  sinceMs: number | null,
  when: (item: T) => number | null | undefined
): T[] {
  if (sinceMs == null) return items;
  return items.filter((item) => {
    const at = when(item);
    return typeof at === "number" && at >= sinceMs;
  });
}
