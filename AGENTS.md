# AGENTS.md — PL Strength Repository Guide

Authoritative guide for AI coding agents and human contributors working on **PL Strength** (`pl-strength-pwa`), the 5/3/1 strength & conditioning PWA for Purchase Line Dragons athletics.

## 1. Architecture Snapshot
- **Frontend**: React 18 + TypeScript + Vite 5 + Tailwind CSS 3 (`tailwind.config.cjs`, `postcss.config.cjs`) + `react-router-dom` v6 (`HashRouter` in `src/main.tsx`).
- **Routing & Code Splitting**: All routes in `src/App.tsx` are lazy-loaded V2 routes (`React.lazy()` + `<Suspense>`). Legacy V1 routes have been retired.
- **Hosting**: Cloudflare Pages serves `dist/` (configured via `wrangler.jsonc` and `public/_headers`). **`dist/` is intentionally committed** (see `.gitignore`) — always rebuild `dist/` before pushing releases.
- **Backend**: Firebase Auth, Firestore (`firestore.rules`, `firestore.indexes.json`), Firebase Storage (`storage.rules`), and Firebase Cloud Functions on **Node.js 22** (`firebase-functions/`).
- **AI Layer**: Anthropic **Claude Haiku 5.5 (`claude-haiku-5-5`)** called exclusively server-side via Gen 2 `onCall` functions in `firebase-functions/aiCoach.js` using `defineSecret("ANTHROPIC_API_KEY")`.

## 2. Key Directories & Modules
- `src/App.tsx` — Root router, auth gate, `APP_VERSION` (must match `public/sw.js` `CACHE_NAME`).
- `src/lib/firebase.ts` — Defensive Firebase initialization + local emulator wiring (`VITE_USE_EMULATORS=1`).
- `src/lib/db/` — Modular Firestore domain layer (`client.ts`, `teams.ts`, `equipment.ts`, `schemas.ts` with Zod runtime validation, `program.ts`, `reports.ts`, `quotes.ts`, `attendance.ts`, `core.ts`) re-exported via `src/lib/db/index.ts`.
- `src/features/` — Extracted feature modules (`attendance/attendanceUtils.ts`, `roster/RosterParts.tsx`).
- `src/lib/season.ts` & `src/lib/useSeason.ts` — Per-team season rollover, archive, and undo engine.
- `src/lib/tm.ts` — 5/3/1 percentages, Epley 1RM formula, plate rounding.
- `src/lib/athleteReport.ts` & `src/lib/reportHtml.ts` — Branded printable athlete PDF report card with SVG est. 1RM charts and optional coach/AI narrative.
- `src/lib/aiReport.ts` & `src/lib/aiCoachClient.ts` — Privacy-safe client wrappers for the 4 AI Cloud Functions (zero PII sent; local `{{NAME}}` and `{{A01}}` interpolation).
- `src/components/AthleteReportNarrativeCard.tsx`, `ProgressionAdvisorCard.tsx`, `CoachAssistantDrawer.tsx`, `SessionAiHelper.tsx` — Modular V2 AI UI components.
- `firebase-functions/coachSignIn.js` — Server-side coach/admin sign-in & code rotation issuing Firebase Auth Custom Claims (`staffSession: 2`, `coach`, `admin`, `adminSession`).
- `firebase-functions/aiCoach.js` — Server-side AI Coach suite (`generateAthleteReportNarrative`, `adviseAthleteProgression`, `askRosterAssistant`, `athleteSessionHelper`).
- `tests/` — Node test runner + Firebase Emulator security rules & integration tests (`cd tests && npm test`).

## 3. Non-Negotiable Invariants
1. **Security & Roles**:
   - Coach/admin privileges come **strictly from Firebase Auth Custom Claims** issued by `coachSignIn` (`sign_in_provider == "custom"`, `staffSession == 2`, `coach == true`, plus `adminSession == true` for admin). Never trust browser-written `roles/{uid}` documents for authorization.
   - Never bundle passcodes or API keys in `VITE_*` env vars or client code. All secrets live in Firebase Secret Manager (`COACH_PASSCODE`, `ADMIN_COACH_PASSCODE`, `STAFF_CODE_KEY`, `ANTHROPIC_API_KEY`).
   - Sign-in codes changed in Team Admin are stored as scrypt hashes in `serverConfig/passcodes` (server only). The coach code alone also keeps a copy sealed with AES-256-GCM under `STAFF_CODE_KEY` (32+ random characters), so a verified admin session can view it via `manageStaffCodes` `viewCoach`; every view is recorded in `staffCodeViews` (server only). The admin code is never viewable.
   - Keep `build.sourcemap: false` in `vite.config.ts` so source maps are never published to `dist/`.
2. **Student Privacy (FERPA-conscious AI)**:
   - Never transmit student names, emails, UIDs, or passcodes to Anthropic. All AI inputs must pass through strict numeric/categorical allowlists (`sanitizeMetrics`, `sanitizeProgressionInput`, `sanitizeRosterSnapshot`) and use `{{NAME}}` or `{{A01}}` placeholders interpolated locally in the browser.
   - All Claude Haiku 5.5 calls must omit `temperature`, `top_p`, `top_k`, and `budget_tokens`, and use `thinking: { type: "disabled" }` + `output_config: { effort, format: { type: "json_schema", ... } }`.
3. **Defensive Offline Firebase**:
   - Preserve null-safe checks (`if (!fb.db)`) and `localStorage` fallbacks when editing `src/lib/*`.
4. **Release & Cache-Busting Sync**:
   - When shipping UI changes, bump `APP_VERSION` (`src/App.tsx`) and `CACHE_NAME` (`public/sw.js`) to the same version, then run `npm run build` so `dist/` is up to date.
   - Do not modify `public/football-simulator.html` or `public/data/football-2026.*` without updating `football-simulator.lock.json` via `npm run sync:football`.

## 4. Required Verification Commands
Run before finishing any change:
```bash
npm test                # Frontend Vitest suite (5/3/1 math, reports, AI privacy, storage)
npm run test:unit       # Cloud Functions unit tests (aiCoach + coachSignIn fakes)
npm run lint            # Biome linter across src, scripts, firebase-functions
npm run typecheck       # TypeScript strict check (tsc --noEmit)
npm run verify:football # Verify vendored football simulator lockfile
npm run build           # Production Vite build (updates dist/)
```
When editing `firestore.rules`, `coachSignIn.js`, or `src/lib/season.ts`, also run the Firebase Emulator test suite (requires Java 11+):
```bash
cd tests && npm install && npm test
```
