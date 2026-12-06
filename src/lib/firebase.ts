import { getApps, initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth } from "firebase/auth";
import { connectFirestoreEmulator, getFirestore } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions } from "firebase/functions";
import { getStorage } from "firebase/storage";

export type FirebaseHandles = {
  app: ReturnType<typeof initializeApp>;
  auth: ReturnType<typeof getAuth>;
  db: ReturnType<typeof getFirestore>;
  storage: ReturnType<typeof getStorage>;
};

let cached: FirebaseHandles | null = null;
let cachedSecondaryAuth: ReturnType<typeof getAuth> | null = null;
const SECONDARY_APP_NAME = "secondary-auth";

const resolveConfig = (): Record<string, any> | null => {
  const globalConfig =
    typeof window !== "undefined" ? (window as any).__FBCONFIG__ : undefined;
  if (globalConfig?.apiKey) return globalConfig;

  const env: Record<string, any> | undefined = (import.meta as any)?.env;
  if (env?.VITE_FIREBASE_API_KEY) {
    return {
      apiKey: env.VITE_FIREBASE_API_KEY,
      authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: env.VITE_FIREBASE_PROJECT_ID,
      storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
      appId: env.VITE_FIREBASE_APP_ID,
      measurementId: env.VITE_FIREBASE_MEASUREMENT_ID,
    };
  }

  const globalThisConfig =
    typeof globalThis !== "undefined"
      ? (globalThis as any).__FBCONFIG__
      : undefined;
  if (globalThisConfig?.apiKey) return globalThisConfig;

  return null;
};

// Local testing only: `VITE_USE_EMULATORS=1 npm run dev` talks to the Firebase
// emulators instead of the live project. Vite replaces this at build time, so
// none of the emulator wiring ships in the production bundle.
const USE_EMULATORS =
  import.meta.env.DEV && import.meta.env.VITE_USE_EMULATORS === "1";
// "demo-" projects can never reach live Firebase, even by mistake.
export const EMULATOR_PROJECT_ID = "demo-pl-strength";

export function tryInitFirebase(): FirebaseHandles | null {
  if (cached) return cached;
  const resolved = resolveConfig();
  const cfg =
    resolved && USE_EMULATORS
      ? { ...resolved, projectId: EMULATOR_PROJECT_ID }
      : resolved;
  if (!cfg?.apiKey || !cfg.projectId) return null;
  try {
    const existing = getApps().find((app) => app.name === "[DEFAULT]");
    const app = existing ?? initializeApp(cfg);
    cached = {
      app,
      auth: getAuth(app),
      db: getFirestore(app),
      storage: getStorage(app),
    };
    if (USE_EMULATORS && !existing) {
      connectAuthEmulator(cached.auth, "http://127.0.0.1:9099", { disableWarnings: true });
      connectFirestoreEmulator(cached.db, "127.0.0.1", 8080);
      connectFunctionsEmulator(getFunctions(app), "127.0.0.1", 5001);
    }
    return cached;
  } catch (err) {
    console.warn("Firebase init failed", err);
    return null;
  }
}

export function resetFirebaseCache() {
  cached = null;
  cachedSecondaryAuth = null;
}

export function getSecondaryAuth(): ReturnType<typeof getAuth> | null {
  if (cachedSecondaryAuth) return cachedSecondaryAuth;
  const resolved = resolveConfig();
  const cfg =
    resolved && USE_EMULATORS
      ? { ...resolved, projectId: EMULATOR_PROJECT_ID }
      : resolved;
  if (!cfg?.apiKey || !cfg.projectId) return null;

  const existing = getApps().find((app) => app.name === SECONDARY_APP_NAME);
  const app = existing ?? initializeApp(cfg, SECONDARY_APP_NAME);
  cachedSecondaryAuth = getAuth(app);
  if (USE_EMULATORS && !existing) {
    connectAuthEmulator(cachedSecondaryAuth, "http://127.0.0.1:9099", { disableWarnings: true });
  }
  return cachedSecondaryAuth;
}
