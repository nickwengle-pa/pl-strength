// Starts the Firebase emulators (Auth, Firestore, Functions) on a throwaway
// "demo-" project and runs every *.test.mjs file against them. A demo project
// cannot reach live Firebase, so this is safe to run at any time.
//
//   cd tests && npm install && npm test
//
// Needs Java 11+ for the Firestore emulator.
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

// Test-only codes for the Functions emulator. The real ones live in Firebase
// Secret Manager and are never written to disk.
// Written every run so it always matches tests/helpers.mjs.
const secretFile = resolve(root, "firebase-functions/.secret.local");
writeFileSync(secretFile, "COACH_PASSCODE=TESTCOACH1\nADMIN_COACH_PASSCODE=TESTADMIN2\nSTAFF_CODE_KEY=emulator-only-view-key-0123456789abcdef\n");

// firebase-functions/node_modules is committed from Windows, so its launcher
// has no execute bit on macOS/Linux and the emulator cannot start it.
try {
  chmodSync(resolve(root, "firebase-functions/node_modules/.bin/firebase-functions"), 0o755);
} catch {}

const firebaseBin = resolve(here, "node_modules/.bin/firebase");
const result = spawnSync(
  firebaseBin,
  [
    "emulators:exec",
    "--project",
    "demo-pl-strength",
    "--only",
    "auth,firestore,functions",
    "node --test --test-concurrency=1 --test-reporter=spec tests/rules.test.mjs tests/season.test.mjs tests/coachSignIn.test.mjs tests/coachSignIn.unit.test.mjs tests/aiCoach.unit.test.mjs",
  ],
  { cwd: root, stdio: "inherit" }
);
process.exit(result.status ?? 1);
