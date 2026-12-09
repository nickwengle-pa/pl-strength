import {
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  type Firestore,
  type Timestamp,
} from "firebase/firestore";
import { resolveHandles, toMillis } from "./client";
import {
  parseExerciseLibraryItems,
  parseProgramOutline,
  type ExerciseLibraryItem,
} from "./schemas";

export type { ExerciseLibraryItem };

const PROGRAM_OUTLINE_STORAGE_KEY = "pl-strength.program-outline";
const PROGRAM_OUTLINE_COLLECTION = "config";
const PROGRAM_OUTLINE_DOC_ID = "programOutline";
const EXERCISE_LIBRARY_STORAGE_KEY = "pl-strength.exercises";
const EXERCISE_LIBRARY_DOC_ID = "exerciseLibrary";

const programOutlineRef = (database: Firestore) =>
  doc(database, PROGRAM_OUTLINE_COLLECTION, PROGRAM_OUTLINE_DOC_ID);
const exerciseLibraryRef = (database: Firestore) =>
  doc(database, PROGRAM_OUTLINE_COLLECTION, EXERCISE_LIBRARY_DOC_ID);

export type ProgramOutlineAccessory = {
  name?: string;
  prescription?: string;
};

export type ProgramOutlineRecord = {
  turfWarmup?: string[];
  hipMobility?: {
    note?: string;
    url?: string;
    embed?: string;
  };
  plyometrics?: string[];
  plyoDays?: string[];
  coreWarmup?: string[];
  liftWeeks?: Array<{
    week?: string;
    days?: string[];
  }>;
  deadliftAccessory?: ProgramOutlineAccessory[];
  benchAccessory?: ProgramOutlineAccessory[];
  squatAccessory?: ProgramOutlineAccessory[];
  updatedAt?: Timestamp;
  createdAt?: Timestamp;
};

export type ExerciseLibraryStatus = {
  items: ExerciseLibraryItem[];
  updatedAtMs: number | null;
};

type ExerciseLibraryRecord = {
  items?: ExerciseLibraryItem[];
  updatedAt?: Timestamp;
  createdAt?: Timestamp;
};

const getTimestampMillis = (value: unknown): number | null => {
  const ms = toMillis(value);
  return ms > 0 ? ms : null;
};

const readExerciseLibraryFromStorage = (): ExerciseLibraryItem[] => {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(EXERCISE_LIBRARY_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parseExerciseLibraryItems(parsed);
    }
    if (parsed && typeof parsed === "object") {
      const items = (parsed as { items?: unknown }).items;
      return parseExerciseLibraryItems(items);
    }
  } catch (err) {
    console.warn("Failed to read exercise library from storage", err);
  }
  return [];
};

const writeExerciseLibraryToStorage = (items: ExerciseLibraryItem[]): void => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      EXERCISE_LIBRARY_STORAGE_KEY,
      JSON.stringify(parseExerciseLibraryItems(items))
    );
  } catch (err) {
    console.warn("Failed to persist exercise library locally", err);
  }
};

const readProgramOutlineFromStorage = (): ProgramOutlineRecord | null => {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PROGRAM_OUTLINE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseProgramOutline(parsed) as ProgramOutlineRecord | null;
  } catch (err) {
    console.warn("Failed to read program outline from storage", err);
  }
  return null;
};

const writeProgramOutlineToStorage = (outline: ProgramOutlineRecord | null): void => {
  if (typeof window === "undefined") return;
  try {
    if (!outline) {
      window.localStorage.removeItem(PROGRAM_OUTLINE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PROGRAM_OUTLINE_STORAGE_KEY, JSON.stringify(outline));
    }
  } catch (err) {
    console.warn("Failed to persist program outline locally", err);
  }
};

export async function loadProgramOutline(): Promise<ProgramOutlineRecord | null> {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    return readProgramOutlineFromStorage();
  }
  try {
    const snapshot = await getDoc(programOutlineRef(database));
    if (!snapshot.exists()) {
      return readProgramOutlineFromStorage();
    }
    const data = parseProgramOutline(snapshot.data()) as ProgramOutlineRecord | null;
    if (data) writeProgramOutlineToStorage(data);
    return data;
  } catch (err) {
    console.warn("Failed to load program outline", err);
    return readProgramOutlineFromStorage();
  }
}

export async function saveProgramOutline(
  outline: ProgramOutlineRecord,
  options?: { requireRemote?: boolean }
): Promise<void> {
  const requireRemote = options?.requireRemote === true;
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    if (requireRemote) {
      throw new Error("Firebase is not available to sync the program outline right now.");
    }
    writeProgramOutlineToStorage(outline);
    return;
  }
  try {
    const payload: Record<string, unknown> = {
      ...outline,
      updatedAt: serverTimestamp(),
    };
    if (!outline?.createdAt) {
      payload.createdAt = serverTimestamp();
    }
    await setDoc(programOutlineRef(database), payload, { merge: true });
    writeProgramOutlineToStorage(outline);
  } catch (err) {
    console.warn("Failed to save program outline", err);
    if (requireRemote) {
      throw err instanceof Error
        ? err
        : new Error("Failed to save program outline to Firebase.");
    }
    writeProgramOutlineToStorage(outline);
  }
}

export function subscribeProgramOutline(
  listener: (outline: ProgramOutlineRecord | null) => void
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    const initial = readProgramOutlineFromStorage();
    listener(initial);
    if (typeof window === "undefined") {
      return () => undefined;
    }
    const handler = (event: StorageEvent) => {
      if (event.key === PROGRAM_OUTLINE_STORAGE_KEY) {
        listener(readProgramOutlineFromStorage());
      }
    };
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("storage", handler);
    };
  }

  try {
    return onSnapshot(
      programOutlineRef(database),
      (snapshot) => {
        if (!snapshot.exists()) {
          listener(null);
          return;
        }
        const data = parseProgramOutline(snapshot.data()) as ProgramOutlineRecord | null;
        if (data) writeProgramOutlineToStorage(data);
        listener(data);
      },
      (error) => {
        console.warn("Program outline subscription error", error);
        listener(readProgramOutlineFromStorage());
      }
    );
  } catch (err) {
    console.warn("Failed to subscribe to program outline", err);
    listener(readProgramOutlineFromStorage());
    return () => undefined;
  }
}

export async function loadExerciseLibrary(
  fallback: ExerciseLibraryItem[] = []
): Promise<ExerciseLibraryItem[]> {
  const handles = resolveHandles();
  const database = handles?.db;
  const fallbackList = parseExerciseLibraryItems(fallback);
  if (!database) {
    const local = readExerciseLibraryFromStorage();
    return local.length ? local : fallbackList;
  }
  try {
    const snapshot = await getDoc(exerciseLibraryRef(database));
    if (!snapshot.exists()) {
      const local = readExerciseLibraryFromStorage();
      return local.length ? local : fallbackList;
    }
    const data = snapshot.data() as ExerciseLibraryRecord;
    if (Array.isArray(data?.items)) {
      const items = parseExerciseLibraryItems(data.items);
      writeExerciseLibraryToStorage(items);
      return items;
    }
    const local = readExerciseLibraryFromStorage();
    return local.length ? local : fallbackList;
  } catch (err) {
    console.warn("Failed to load exercise library", err);
    const local = readExerciseLibraryFromStorage();
    return local.length ? local : fallbackList;
  }
}

export async function saveExerciseLibrary(
  items: ExerciseLibraryItem[],
  options?: { requireRemote?: boolean }
): Promise<void> {
  const requireRemote = options?.requireRemote === true;
  const normalized = parseExerciseLibraryItems(items);

  const handles = resolveHandles();
  const database = handles?.db;
  if (!database) {
    if (requireRemote) {
      throw new Error("Firebase is not available to sync the exercise library right now.");
    }
    writeExerciseLibraryToStorage(normalized);
    return;
  }

  try {
    const ref = exerciseLibraryRef(database);
    const existing = await getDoc(ref);
    const payload: Record<string, unknown> = {
      items: normalized,
      updatedAt: serverTimestamp(),
    };
    if (!existing.exists()) {
      payload.createdAt = serverTimestamp();
    }
    await setDoc(ref, payload, { merge: true });
    writeExerciseLibraryToStorage(normalized);
  } catch (err) {
    console.warn("Failed to save exercise library", err);
    if (requireRemote) {
      throw err instanceof Error
        ? err
        : new Error("Failed to save exercise library to Firebase.");
    }
    writeExerciseLibraryToStorage(normalized);
  }
}

export function subscribeExerciseLibrary(
  listener: (items: ExerciseLibraryItem[]) => void,
  fallback: ExerciseLibraryItem[] = []
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;
  const fallbackList = parseExerciseLibraryItems(fallback);
  const withFallback = (items: ExerciseLibraryItem[]): ExerciseLibraryItem[] =>
    items.length ? items : fallbackList;

  if (!database) {
    listener(withFallback(readExerciseLibraryFromStorage()));
    if (typeof window === "undefined") {
      return () => undefined;
    }
    const handler = (event: StorageEvent) => {
      if (event.key === EXERCISE_LIBRARY_STORAGE_KEY) {
        listener(withFallback(readExerciseLibraryFromStorage()));
      }
    };
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("storage", handler);
    };
  }

  try {
    return onSnapshot(
      exerciseLibraryRef(database),
      (snapshot) => {
        if (!snapshot.exists()) {
          listener(withFallback(readExerciseLibraryFromStorage()));
          return;
        }
        const data = snapshot.data() as ExerciseLibraryRecord;
        if (Array.isArray(data?.items)) {
          const items = parseExerciseLibraryItems(data.items);
          writeExerciseLibraryToStorage(items);
          listener(items);
          return;
        }
        listener(withFallback(readExerciseLibraryFromStorage()));
      },
      (error) => {
        console.warn("Exercise library subscription error", error);
        listener(withFallback(readExerciseLibraryFromStorage()));
      }
    );
  } catch (err) {
    console.warn("Failed to subscribe to exercise library", err);
    listener(withFallback(readExerciseLibraryFromStorage()));
    return () => undefined;
  }
}

export function subscribeExerciseLibraryStatus(
  listener: (status: ExerciseLibraryStatus) => void,
  fallback: ExerciseLibraryItem[] = []
): () => void {
  const handles = resolveHandles();
  const database = handles?.db;
  const fallbackList = parseExerciseLibraryItems(fallback);
  const withFallback = (items: ExerciseLibraryItem[]): ExerciseLibraryItem[] =>
    items.length ? items : fallbackList;

  if (!database) {
    listener({
      items: withFallback(readExerciseLibraryFromStorage()),
      updatedAtMs: null,
    });
    if (typeof window === "undefined") {
      return () => undefined;
    }
    const handler = (event: StorageEvent) => {
      if (event.key === EXERCISE_LIBRARY_STORAGE_KEY) {
        listener({
          items: withFallback(readExerciseLibraryFromStorage()),
          updatedAtMs: null,
        });
      }
    };
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("storage", handler);
    };
  }

  try {
    return onSnapshot(
      exerciseLibraryRef(database),
      (snapshot) => {
        if (!snapshot.exists()) {
          listener({
            items: withFallback(readExerciseLibraryFromStorage()),
            updatedAtMs: null,
          });
          return;
        }
        const data = snapshot.data() as ExerciseLibraryRecord;
        const updatedAtMs =
          getTimestampMillis(data?.updatedAt) ?? getTimestampMillis(data?.createdAt);

        if (Array.isArray(data?.items)) {
          const items = parseExerciseLibraryItems(data.items);
          writeExerciseLibraryToStorage(items);
          listener({ items, updatedAtMs });
          return;
        }

        listener({
          items: withFallback(readExerciseLibraryFromStorage()),
          updatedAtMs,
        });
      },
      (error) => {
        console.warn("Exercise library status subscription error", error);
        listener({
          items: withFallback(readExerciseLibraryFromStorage()),
          updatedAtMs: null,
        });
      }
    );
  } catch (err) {
    console.warn("Failed to subscribe to exercise library status", err);
    listener({
      items: withFallback(readExerciseLibraryFromStorage()),
      updatedAtMs: null,
    });
    return () => undefined;
  }
}
