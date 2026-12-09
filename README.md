# PL Strength — Purchase Line Dragons 5/3/1 Strength & Conditioning PWA

Offline-first React + TypeScript + Firebase Progressive Web App for Purchase Line athletics strength & conditioning (5/3/1 training cycles, attendance sheets, check-in review, printable PDF report cards, per-team season rollovers, and FERPA-safe AI coaching tools).

## Stack
- **Frontend**: React 18, TypeScript, Vite 5, Tailwind CSS 3, React Router v6 (`HashRouter`), Zod runtime boundary schemas
- **Backend**: Firebase Auth (Custom Claims for staff sessions), Cloud Firestore, Firebase Storage, Cloud Functions on Node.js 22 (`firebase-functions/`)
- **AI Coaching Suite**: Anthropic Claude Haiku 5.5 (`claude-haiku-5-5`) called exclusively server-side via Gen 2 `onCall` functions (`firebase-functions/aiCoach.js`) with zero student PII sent upstream
- **Hosting**: Cloudflare Pages serving built `dist/` (`wrangler.jsonc`, `public/_headers`)

## Quick Start
```bash
npm install
npm run dev
```

Copy `.env.local.example` to `.env.local` for local Firebase web config (`VITE_FIREBASE_*`). Never put passcodes or API keys in `.env.local` — all staff passcodes and `ANTHROPIC_API_KEY` live in Firebase Secret Manager.

## Verification & Quality Gates
```bash
npm test                # Frontend Vitest suite (5/3/1 math, reports, schemas, attendance, AI privacy)
npm run test:unit       # Cloud Functions unit tests (aiCoach + coachSignIn)
npm run lint            # Biome linter across src, scripts, firebase-functions
npm run typecheck       # TypeScript strict check (tsc --noEmit)
npm run verify:football # Verify vendored football simulator lockfile
npm run build           # Production Vite build (updates dist/)
```

### Firebase Emulator Security & Season Suite
Requires Java 11+:
```bash
cd tests && npm install && npm test
```

## Deploying Backend Changes
See [`firebase-functions/README.md`](./firebase-functions/README.md) for Secret Manager setup and PowerShell/Bash `firebase deploy` commands.

For architecture details, non-negotiable security/FERPA invariants, and module layout, see [`AGENTS.md`](./AGENTS.md).
