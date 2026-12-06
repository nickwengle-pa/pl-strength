export const PROJECT_ID = "demo-pl-strength";
export const FIRESTORE = { host: "127.0.0.1", port: 8080 };
export const AUTH_URL = "http://127.0.0.1:9099";
export const FUNCTIONS = { host: "127.0.0.1", port: 5001 };

// Must match firebase-functions/.secret.local written by run.mjs.
export const COACH_CODE = "TESTCOACH1";
export const ADMIN_CODE = "TESTADMIN2";

const DOCUMENTS_URL = `http://${FIRESTORE.host}:${FIRESTORE.port}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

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

const toValue = (value) => {
  if (value === null) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return { integerValue: String(value) };
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toValue) } };
  return {
    mapValue: {
      fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toValue(v)])),
    },
  };
};

/**
 * Write a document the way the old, open rules would have let a browser write
 * it (or the way the server would): straight into the emulator, rules bypassed.
 */
export async function writeAsOwner(path, data) {
  const res = await fetch(`${DOCUMENTS_URL}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toValue(data).mapValue.fields }),
  });
  if (!res.ok) throw new Error(`Failed to seed ${path}: ${res.status} ${await res.text()}`);
}
