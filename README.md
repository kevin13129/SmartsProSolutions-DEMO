# Smarts Pro Solutions

Website, interactive cleaning estimate calculator, and automated walkthrough/appointment request system for **Smarts Pro Solutions**, serving Shreveport, Bossier City, and Northwest Louisiana (founded 2012). Built with static HTML, CSS, vanilla JavaScript, and Node 24 Vercel serverless API routes—with zero npm dependencies.

## Quick links (single source of truth)

| Document | When to read it |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Repository rules and security boundaries for AI tools and developers |
| [DESIGN.md](DESIGN.md) | Audience, brand colors, self-hosted fonts, imagery, and desktop/mobile layout |
| [LAUNCH.md](LAUNCH.md) | Pre-handoff and post-deployment verification checklist |
| [docs/SECURITY-HANDOFF.md](docs/SECURITY-HANDOFF.md) | Current security controls, email/calendar webhook setup, and verification record |
| [docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md) | Dated 2026-10-19 security foundation record and hosting/account checklist |
| [docs/SECURITY-ROADMAP.md](docs/SECURITY-ROADMAP.md) | Requirements for intake (implemented) and future database, staff auth, and online payments (not built) |
| [SECURITY.md](SECURITY.md) | Private vulnerability reporting policy |

## How customer flows work today

No online payments are collected anywhere on the site (`onlinePaymentsEnabled: false`). A **50% deposit is required in person** at service.

1. **Residential, Move-In / Move-Out, and Airbnb / STR customers (5-step flow):**
   - Complete Step 1 (Service Type), Step 2 (Property Size & Clean Tier), Step 3 (4-question Home Info, including flat `+$35` pet detailing), Step 4 (Weekly-anchor flat-rate frequency), and Step 5 (8 `"Starting from"` add-ons, optional stackable Priority Focus Levels 1–6, and free-text notes).
   - Open **Review Estimate & Pick a Time**, choose a Mon–Fri day (vertical scroll-snap wheel) and arrival window (`8:00–11:00`, `11:00–2:00`, `2:00–4:30`), enter First Name, Last Name, Phone, and Email, and submit to `POST /api/estimate-request`.
2. **Commercial & Offices customers (2-step walkthrough flow):**
   - Select **Commercial & Offices**, choose a preferred cleaning cadence (including Commercial-only **Overnight** Mon–Fri nights) with no dollar price tags, and open **Review Walkthrough & Pick a Time**.
   - Pricing displays **`Custom Quote at Walkthrough`** across the calculator, modal, emails, and `.ics` invites so the owner settles pricing on-site. Commercial Overnight books a tentative night window (`6–10 PM`, `9 PM–1 AM`, or `11 PM–3 AM`) and instructs the customer to call `(318) 564-4360` for keys, alarms, and scope.
3. **What happens on submit (success vs. failure):**
   - **Browser → `/api/estimate-request` → `server/intake-service.mjs`:** Client strips browser totals; server validates all fields, recalculates authoritative pricing, checks live availability (`GET /api/calendar-availability`), enforces honeypot + rate limits + idempotency, and dispatches owner + customer emails and calendar sync via `EMAIL_WEBHOOK_URL` (Google Apps Script) or `RESEND_API_KEY` (Resend).
   - **On success:** Customer sees a confirmed receipt with Reference ID (`SPS-...`), downloadable `.ics` calendar file, and an HMAC-signed `updateToken` allowing online upgrade/add-only edits until 24 hours before the appointment (date/time and identity stay locked).
   - **On failure (fail-closed):** If no email provider is configured (`503`) or automated delivery/customer confirmation fails (`502`), the modal never fakes confirmation—it shows an `ACTION REQUIRED` notice, a Retry button, a scrubbed `mailto:` link (never containing owner-only Finish-Early links), and an `.ics` download.
   - **Without JavaScript:** Static HTML contains zero `<form>`, `<textarea>`, `email`, or `tel` inputs (`form-action 'none'`); visitors see clear phone/email contact details to book by calling `(318) 564-4360`.

## Current status at a glance

- **Code present & locally tested:** Static site, calculator, Commercial walkthrough flow, `/api/calendar-availability`, `/api/estimate-request`, `/api/finish-early`, strict CSP, and manifest-only `dist/` build (verified locally with synthetic data via `npm run build` and `npm run test:browser`).
- **Externally verified (reported by owner):** Live Vercel deployment, automated Gmail delivery, and Google Calendar sync were previously verified outside this workspace. Automated post-deploy verification (`npm run security:verify`) against the latest local revisions has not yet been re-run here — see [LAUNCH.md](LAUNCH.md).
- **Not built:** Database persistence, staff login/admin portal, and online payment processing (see [docs/SECURITY-ROADMAP.md](docs/SECURITY-ROADMAP.md) Sections 2–3).

## Local development & checks

Install Node.js 24 (zero external npm packages required).

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run dev            # Runs tests, builds dist/, and starts local preview on http://127.0.0.1:3000
npm run build          # Runs tests/security.test.mjs and builds manifest-only dist/
npm run test:browser   # Headless Chrome/Chromium/Edge checks (optional CHROME_PATH=...)
npm run preview        # Serves existing dist/ + local /api/* routes with security headers
```

After deploying to the canonical HTTPS host, run:

```sh
npm run security:verify -- https://YOUR-DEPLOYED-HOST
```

## Deployment & public build boundary

- **Vercel (`vercel.json`):** Builds with `npm run build`, publishes `dist/` for static files, serves `api/*.mjs` serverless functions, and owns the canonical HTTP security headers. Required server env vars are listed in `.env.example` (never commit real values).
- **Manifest allowlist (`security/public-files.json`):** `scripts/build.mjs` copies only approved public files into `dist/` and generates `dist/_headers`. Docs, tests, `server/`, `api/`, and `.env` files are never copied into `dist/`.
- **Note on `netlify.toml`:** `netlify.toml` publishes static `dist/` only and does **not** run the Vercel `api/*.mjs` serverless endpoints without separate Netlify Functions adapters.

## Key files

| Path | Purpose |
| --- | --- |
| `index.html`, `404.html` | Public landing page, calculator wizard, modal shell, legal/privacy drawer, and 404 page |
| `assets/js/calculator.js` | Display-only pricing calculator, 5-step residential & 2-step commercial flows |
| `assets/js/booking-modal.js` | Progressive-enhanced calendar wheel, contact validation, confirmation, and edit UI |
| `assets/js/api.js` | Same-origin `/api/*` client bridge and legacy `localStorage` cleanup |
| `assets/js/finish-early.js` | Two-step confirmation script for `/api/finish-early` |
| `assets/js/main.js` | Navigation drawer, hero slideshow, service tabs, and checklist interactions |
| `assets/css/`, `assets/fonts/`, `assets/images/` | External stylesheets, self-hosted Latin `.woff2` fonts (OFL licenses + hashes), and images |
| `api/*.mjs`, `server/intake-service.mjs` | Serverless intake, authoritative pricing, calendar sync, email dispatch, and signed tokens |
| `security/public-files.json`, `vercel.json` | Explicit public publish allowlist and canonical HTTP security header policy |
| `scripts/`, `tests/security.test.mjs` | Build, local preview, headless browser verification, deploy probe, and security tests |
