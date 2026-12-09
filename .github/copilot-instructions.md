See [AGENTS.md](../AGENTS.md) at the repository root for the canonical project architecture, security/privacy invariants, AI Cloud Functions conventions, and verification commands.

Quick reminders:
- All routes are lazy-loaded V2 routes in `src/App.tsx`; V1 has been retired.
- Coach/admin roles are enforced strictly via Firebase Auth Custom Claims (`staffSession == 2`), never client-written `roles/{uid}` docs.
- Never put passcodes or `ANTHROPIC_API_KEY` in `VITE_*` variables; use Firebase Secret Manager in `firebase-functions/`.
- Never send student PII (names, emails, UIDs) to AI APIs; use `{{NAME}}` / `{{A01}}` placeholders resolved in the browser.
- Run `npm run test:unit`, `npm run typecheck`, and `npm run build` before finishing changes, keeping `APP_VERSION` (`src/App.tsx`) and `CACHE_NAME` (`public/sw.js`) in sync when releasing.
