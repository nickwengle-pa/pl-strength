export const PROJECT_ID = "demo-pl-strength";
export const FIRESTORE = { host: "127.0.0.1", port: 8080 };
export const AUTH_URL = "http://127.0.0.1:9099";
export const FUNCTIONS = { host: "127.0.0.1", port: 5001 };

// Must match firebase-functions/.secret.local written by run.mjs.
export const COACH_CODE = "TESTCOACH";
export const ADMIN_CODE = "TESTADMIN";

/** Wipe every emulator document and account so tests do not leak into each other. */
export async function resetEmulators() {
  const targets = [
    `http://${FIRESTORE.host}:${FIRESTORE.port}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    `${AUTH_URL}/emulator/v1/projects/${PROJECT_ID}/accounts`,
  ];
  for (const url of targets) {
    const res = await fetch(url, { method: "DELETE" });
    if (!res.ok) throw new Error(`Failed to reset emulator: ${url} -> ${res.status}`);
  }
}
