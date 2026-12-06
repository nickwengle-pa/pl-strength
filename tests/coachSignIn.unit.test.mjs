// Failure the emulator cannot produce: the live project refusing to sign a
// token (missing "Service Account Token Creator"). Uses fakes, no emulator.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createCoachSignIn } = require("../firebase-functions/coachSignIn.js");

test("if the project cannot sign tokens, an existing coach's account is left untouched", async () => {
  const calls = [];
  const auth = {
    getUserByEmail: async () => ({ uid: "legacy-coach" }),
    createUser: async () => assert.fail("must not create a user"),
    updateUser: async () => calls.push("updateUser"),
    createCustomToken: async () => {
      const err = new Error("Permission iam.serviceAccounts.signBlob denied");
      err.code = "auth/insufficient-permission";
      throw err;
    },
  };
  const emptySnap = { exists: false, data: () => undefined };
  const db = {
    collection: (name) => ({
      doc: () => ({
        get: async () => emptySnap,
        set: async () => calls.push(`set:${name}`),
      }),
    }),
    runTransaction: async () => calls.push("transaction"),
  };
  const coachSignIn = createCoachSignIn({
    auth,
    db,
    FieldValue: { serverTimestamp: () => "ts", delete: () => "del" },
    getCodes: () => ({ coach: "RIGHTCODE", admin: "ADMINCODE" }),
  });

  await assert.rejects(
    coachSignIn({ firstName: "Old", lastName: "Timer", code: "rightcode" }, { ip: "1.2.3.4" }),
    (err) => err.code === "auth/insufficient-permission"
  );
  assert.deepEqual(calls, [], "no password change and no role write before the token is proven");
});
