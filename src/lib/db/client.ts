import { tryInitFirebase, type FirebaseHandles } from "../firebase";

export const LOCAL_UID = "local";
export const AUTH_DELETE_QUEUE_COLLECTION = "authDeleteQueue";

export type FirebaseExports = {
  readonly app?: FirebaseHandles["app"];
  readonly auth?: FirebaseHandles["auth"];
  readonly db?: FirebaseHandles["db"];
  readonly storage?: FirebaseHandles["storage"];
};

let handlesCache: FirebaseHandles | null = null;

export const resolveHandles = (): FirebaseHandles | null => {
  if (!handlesCache) {
    handlesCache = tryInitFirebase();
  }
  return handlesCache;
};

export const fb = {} as FirebaseExports;
Object.defineProperties(fb, {
  app: { enumerable: true, get: () => resolveHandles()?.app },
  auth: { enumerable: true, get: () => resolveHandles()?.auth },
  db: { enumerable: true, get: () => resolveHandles()?.db },
  storage: { enumerable: true, get: () => resolveHandles()?.storage },
});

export const hasFirebase = (): boolean => !!resolveHandles();

/**
 * Safely converts a Firestore Timestamp, epoch ms number, or {seconds, nanoseconds}
 * plain object into epoch milliseconds. Returns 0 when missing/invalid.
 */
export const toMillis = (value: unknown): number => {
  if (!value) return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "object") {
    const obj = value as { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown };
    if (typeof obj.toMillis === "function") {
      try {
        const ms = (obj.toMillis as () => number)();
        return Number.isFinite(ms) ? ms : 0;
      } catch {
        return 0;
      }
    }
    if (typeof obj.seconds === "number") {
      const nanos = typeof obj.nanoseconds === "number" ? obj.nanoseconds : 0;
      return obj.seconds * 1000 + Math.round(nanos / 1e6);
    }
  }
  return 0;
};
