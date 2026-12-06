# Cloud Function: Auth Deletion Queue

This directory contains a single Firebase Cloud Function that mirrors the roster deletion queue used in the web app.

When an admin removes a coach from the roster UI we write a document to `authDeleteQueue/{uid}` in Firestore. Deploying this function ensures the corresponding Firebase Auth account is deleted automatically.

## Deploy steps

1. Authenticate with the Firebase CLI and target the relevant project:
   ```bash
   firebase login
   firebase use <your-project-id>
   ```
2. Install function dependencies:
   ```bash
   cd firebase-functions
   npm install
   ```
3. Deploy the function:
   ```bash
   firebase deploy --only functions:handleDeleteAuthUserQueue
   ```

> The functions run on Node.js 22 (Google retired the Node.js 20 runtime on 2026-10-30) and require the default service account to have permission to delete Auth users (enabled by default in Firebase projects).

## Behaviour

- Trigger: Firestore document writes at `authDeleteQueue/{uid}`.
- Action: Calls the Admin SDK `deleteUser(uid)` API.
- Success: The queue document is deleted after the Auth user is removed.
- If the user is already missing in Firebase Auth (`auth/user-not-found`), the queue document is also deleted.
- Failure: The queue document is updated with:
  - `status: "failed"`
  - `lastErrorCode`
  - `lastError`
  - `lastAttemptAt`
  - `attemptCount`

## Retry a failed deletion

Set the queue document back to pending:

```json
{
  "uid": "<target-uid>",
  "status": "pending",
  "requestedAt": "<server timestamp>"
}
```

Any update to `status: "pending"` will re-run the worker.

---

# Cloud Function: Coach sign-in (`coachSignIn`)

Coaches still sign in with first name, last name and one shared code. The code
is checked here, on the server, not in the browser. On a correct code the
function finds or creates the coach's account, writes `roles/{uid}` (stamped
`serverAuth: true`) and returns a sign-in token. Firestore rules only honour
role documents that carry that stamp, and no browser can write it.

- Coach code: role `coach`. Admin code: roles `admin` + `coach`. As before, the
  code used last decides the role.
- 10 wrong codes from one network within 15 minutes locks sign-in for the rest
  of that window (`coachSignInAttempts`, server-only).
- The first time an existing coach signs in this way, their old password
  (which was derived from the old public code) is replaced with a random one.

## One-time setup and deploy (live project is `pl-strength`)

Do these in order. The site must not go out before the function exists.

```bash
# 1. Choose new codes (6+ characters, letters and digits are fine).
firebase functions:secrets:set COACH_PASSCODE --project pl-strength
firebase functions:secrets:set ADMIN_COACH_PASSCODE --project pl-strength

# 2. Deploy the function.
firebase deploy --only functions:coachSignIn --project pl-strength

# 3. Publish the site (merge to the branch Cloudflare Pages serves).
#    Signed-in coaches are asked for the code once more.

# 4. When coach sign-in works on the live site, deploy the rules.
firebase deploy --only firestore:rules --project pl-strength
```

If step 2 or the first sign-in fails with a "signBlob" / token-creator
permission error, grant the function's service account the
**Service Account Token Creator** role in Google Cloud IAM, then retry.

To change a code later, repeat step 1 for that code and step 2. Nobody is
locked out; coaches just type the new code next time.

## Tests

```bash
cd tests && npm install && npm test
```

Runs the rules and this function on local emulators under a `demo-` project,
which cannot reach live Firebase. Needs Java 11+.
