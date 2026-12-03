# Repository instructions for coding agents

## Start here

Read these documents before editing so you work from the current state of the site:

1. **[DESIGN.md](DESIGN.md)** — Read before changing layout, colors, typography, imagery, copy, or mobile/desktop UI.
2. **[docs/SECURITY-HANDOFF.md](docs/SECURITY-HANDOFF.md)** — Read before changing application behavior, `/api/*` endpoints, pricing/scheduling logic, deployment settings, dependencies, or customer-data flows.
3. **[LAUNCH.md](LAUNCH.md)** — Use before handoff or deployment to run supported checks and verify what is locally tested vs. live-verified.

For visual design work, use the [frontend design skill](.agents/skills/frontend-design/SKILL.md) with this site's approved brief in [DESIGN.md](DESIGN.md). Compare the same view on mobile and desktop before and after a change. [Skill source and version](https://github.com/anthropics/skills/tree/6e83444ffacecd38b93d1be8381967de84a427f6/skills/frontend-design).

Check `git status --short` before editing (when working inside a Git clone); preserve existing work and do not assume that an implementation described in documentation has been committed or deployed.

### Current architecture (as implemented in code)

This is a static HTML/CSS/vanilla JavaScript website paired with three Node 24 Vercel serverless API endpoints (`api/calendar-availability.mjs`, `api/estimate-request.mjs`, `api/finish-early.mjs`) backed by `server/intake-service.mjs`.

- **Implemented in code:** Online residential/move/Airbnb estimate requests, Commercial walkthrough requests (`Custom Quote at Walkthrough`, including Commercial-only tentative Overnight slots), live calendar availability, owner + customer email and `.ics` dispatch via Google Apps Script (`EMAIL_WEBHOOK_URL`) or Resend (`RESEND_API_KEY`), HMAC-signed booking updates (`updateToken`), and owner Finish-Early slot release (`/api/finish-early`).
- **Not present:** There is **no database**, **no staff login/accounts**, and **no online payment processor** (`onlinePaymentsEnabled: false`; 50% deposit is required in person).

Security foundations take priority over customer-facing customization.

## Preserve these boundaries

- **Keep server-side intake protections intact.** Online customer intake is enabled only through the hardened `/api/estimate-request` endpoint with server-side validation, authoritative pricing, honeypot, rate limiting, and fail-closed email verification (see [docs/SECURITY-HANDOFF.md](docs/SECURITY-HANDOFF.md) and [docs/SECURITY-ROADMAP.md](docs/SECURITY-ROADMAP.md)). Do not restore fake confirmations, browser lead storage (`localStorage`/`sessionStorage`), public lead viewers, or browser-to-CRM/database submission shortcuts.
- **Treat browser calculator values as display-only.** The client strips totals before submission; authoritative prices, Commercial `Custom Quote at Walkthrough` handling, booking status, and update-floor enforcement must remain in trusted server code (`server/intake-service.mjs`).
- **Never collect payments or sensitive secrets on the site.** No card numbers, CVVs, alarm/gate codes, or secrets belong in browser assets, logs, test fixtures, documentation, or source control. Use synthetic test data for all local checks.
- **Maintain strict CSP and safe DOM rendering.** Use external scripts/styles only, safe DOM APIs (`createElement`/`textContent`/`createElementNS`), and zero raw HTML sinks (`innerHTML`). Keep `frame-src 'none'` and `form-action 'none'` (mount intake inputs progressively via JS so non-JS visitors see phone contact only). Do not add broad CSP exceptions; implement narrow policy changes with matching tests.
- **Publish only the explicit public manifest.** Only files listed in `security/public-files.json` are copied into `dist/` by `scripts/build.mjs`. Never publish or serve the repository root. Keep docs (`AGENTS.md`, `README.md`, `DESIGN.md`, `LAUNCH.md`, `docs/`), tests, server code, and `.env` files outside `dist/`. Update source files, not generated output. `vercel.json` owns the HTTP response-header policy; HTML has a fallback meta CSP and the build generates `_headers` for other hosts.
- **Never leak owner-only action URLs.** Customer confirmation emails and `mailto:` fallbacks must never contain signed `/api/finish-early` URLs.

## Validate and hand off

For application, UI, or security changes, run:

- `npm run build` (runs `tests/security.test.mjs` and builds `dist/`)
- `npm run test:browser` when browser behavior, layout, or CSP changes (requires Chrome/Chromium/Edge; set `CHROME_PATH` if needed)

Do not weaken tests to hide a failure; intentional architecture changes require equivalent protections and updated tests. Documentation-only changes need link/content checks and `npm run build` to confirm `dist/` remains manifest-only.

Before handoff:

1. Walk through [LAUNCH.md](LAUNCH.md) and leave unperformed checks unchecked.
2. After security-relevant work, update the verification record in [docs/SECURITY-HANDOFF.md](docs/SECURITY-HANDOFF.md).
3. Keep **code present**, **tested locally**, **deployed**, and **verified live** strictly distinct. Record pending hosting/account work without claiming it has been verified.
