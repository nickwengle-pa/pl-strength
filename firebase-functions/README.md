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
function finds or creates the coach's account, records the role on the account
(Firebase Auth custom claims `coach` / `admin`) and returns a sign-in token
that carries claims for **that sign-in** (`staffSession`, `adminSession`).

Firestore rules treat someone as a coach only when the session was opened with
a token from this function (custom sign-in with `staffSession == 2`) and the
account carries `coach`. Admin additionally needs `admin` on the account and
`adminSession` on the session, i.e. the admin code was typed on that very
sign-in. Tokens from anywhere else (older builds, the retired
`claimCoachRole`, a password) grant nothing. Nothing stored in Firestore grants
access. `roles/{uid}` is
still written, but only so the app can list coaches and remember team choices.
(Before this, anyone could write their own `roles` document, so it cannot be
trusted, whatever it says.)

- Coach code: role `coach`. Admin code: roles `admin` + `coach`. As before, the
  code used last decides the role for that account: a coach-code sign-in takes
  admin away from that account's other devices within the hour. A device that
  signed in with the coach code never becomes admin, even if someone later uses
  the admin code on the same name.
- Codes must be at least 6 characters, contain both letters and digits, and not
  be an obvious one (`ABC123`, the old `2468` / `1357`, one repeated
  character...). With an unusable coach code the
  function refuses everyone ("Coach Sign-In Is Not Set Up Yet"). With an
  unusable admin code, or an admin code equal to the coach code, nobody gets
  admin. Both cases are written to the function log.
- 10 wrong codes from one network within 15 minutes locks sign-in from that
  network for the rest of that window (`coachSignInAttempts`, server-only).
  Correct sign-ins are not counted. A school usually shares one address, so ten
  wrong tries on school Wi-Fi pause coach sign-in there for up to 15 minutes;
  coaches who are already signed in are not affected.
- The first time an existing coach signs in this way, their old password
  (which was derived from the old public code) is replaced with a random one.

## One-time setup and deploy (live project is `pl-strength`)

Do these in order. The site must not go out before the function exists, and the
rules must not go out before the old `claimCoachRole` function is gone.

```bash
# 1. Choose new codes (6+ characters with letters AND digits, two different codes).
firebase functions:secrets:set COACH_PASSCODE --project pl-strength
firebase functions:secrets:set ADMIN_COACH_PASSCODE --project pl-strength

# 2. Deploy the function.
firebase deploy --only functions:coachSignIn --project pl-strength

# 3. Delete the earlier experiment if it is still deployed. It hands out
#    sign-in tokens against whatever codes it was deployed with.
firebase functions:delete claimCoachRole --project pl-strength

# 4. Publish the site (merge to the branch Cloudflare Pages serves).
#    Signed-in coaches are asked for the code once more.

# 5. When coach sign-in works on the live site, deploy the rules.
firebase deploy --only firestore:rules --project pl-strength
```

If step 2 or the first sign-in fails with a "signBlob" / token-creator
permission error, grant the function's service account the
**Service Account Token Creator** role on itself in Google Cloud IAM, then
retry.

Sign-in only works from site addresses the browser API key allows. On any other
address every sign-in (athletes too) fails with
`auth/permission-denied-on-the-service`. Branch previews under
`pl-strength-app.pages.dev` are allowed; previews under `pl-strength.pages.dev`
are not.

To change a code later, repeat step 1 for that code and step 2. Nobody is
locked out; coaches just type the new code next time. Changing a code does not
sign out coaches who are already in. To make every coach and admin sign in
again (for example if a code leaked), raise `STAFF_SESSION_VERSION` in
`coachSignIn.js` and the matching number in `firestore.rules` and
`src/lib/db.ts`, then deploy the function, the site and the rules.

## If something goes wrong after the rules are deployed

Do not put the old site back. Coaches who have signed in the new way have a
new random password, so the old site cannot sign them in at all.

- Coaches cannot sign in: read the function log
  (`firebase functions:log --only coachSignIn --project pl-strength`). It names
  the cause (codes not usable, token permission missing, too many wrong codes).
  Fix that and redeploy the function; the site and rules stay as they are.
- You need everything open again while you fix it: redeploy the previous
  `firestore.rules` from git history. That reopens the hole, so treat it as
  minutes, not days. Coaches who signed in the new way keep working under the
  old rules too.

## Tests

```bash
cd tests && npm install && npm test
```

Runs the rules and this function on local emulators under a `demo-` project,
which cannot reach live Firebase. Needs Java 11+.

---

# Cloud Function: AI Athlete Report Card Narrative (`generateAthleteReportNarrative`)

Drafts a concise, coach-editable summary + highlights + next-cycle focus for an
athlete's PDF report card using **Anthropic Claude Haiku 5.5 (`claude-haiku-5-5`)**.

- **Hard-capped \$5 budget**: Designed for a \$5 prepaid Anthropic credit balance
  with **auto-reload turned OFF** (when credits hit \$0, calls stop with a clear
  message — zero surprise bills). At \$0.10/1M input and \$0.50/1M output tokens,
  \$5 covers ~25,000+ report drafts.
- **Privacy (FERPA-conscious)**: Student names, emails, UIDs, and passcodes are
  stripped on the client and allowlisted out on the server. Claude writes with
  `{{NAME}}` and the browser inserts the athlete's first name locally.
- **\$0 Cache + Daily Quota**: Results are cached in
  `athletes/{uid}/reportNotes/{noteKey}` by a SHA-256 hash of the anonymized
  metrics. Re-opening or re-printing an unchanged athlete costs \$0 and does not
  count toward the per-coach limit (25 fresh drafts/day/coach in `aiUsage`).
- **Coach-only**: Requires a verified `coachSignIn` session (`staffSession == 2`
  and `coach == true` custom claims).

## One-time setup and deploy (live project is `pl-strength`)

```bash
# 1. Create an API key in the Anthropic Console, load $5 prepaid credits,
#    and verify Auto-Reload is OFF.

# 2. Save the key in Firebase Secret Manager (never in .env or client code):
firebase functions:secrets:set ANTHROPIC_API_KEY --project pl-strength

# 3. Deploy the AI function plus updated Firestore & Storage rules:
firebase deploy --only functions:generateAthleteReportNarrative,firestore:rules,storage --project pl-strength
```

To test the AI unit suite locally without calling Anthropic or Firebase:

```bash
node --test tests/aiCoach.unit.test.mjs
```

