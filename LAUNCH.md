# Launch & Handoff Checklist — Smarts Pro Solutions

Use this checklist before handing off changes or releasing to production. Leave any check unchecked (`[ ]`) until you have actually executed and observed it on the revision being released.

Detailed security controls, Google Apps Script (`2026-12-v12`) setup, and the hosting/account checklist live in **[docs/SECURITY-HANDOFF.md](docs/SECURITY-HANDOFF.md)** and **[docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md)**.

---

## 1. Local Build & Automated Regression Checks

Run these commands from the repository root (Node.js 24, synthetic test data only):

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run test:browser
```

*(If Chrome/Chromium is in a non-standard path, pass `CHROME_PATH=/path/to/chrome npm run test:browser`.)*

- [ ] `npm run build` passes all tests in `tests/security.test.mjs` and writes only the approved files in `security/public-files.json` + `_headers` to `dist/`.
- [ ] `npm run test:browser` passes all 5 headless Chromium suites (calculator/modal/mobile/fonts, CSP attack blocks, JS-disabled check, `/api/finish-early` strict CSP check, `/api/cancel-appointment` strict CSP check).
- [ ] No docs (`AGENTS.md`, `README.md`, `DESIGN.md`, `LAUNCH.md`, `docs/`), tests, `.env`, or `.map` files exist in `dist/`.
- [ ] `npm run preview` serves `http://127.0.0.1:3000` cleanly without console errors or external asset requests.

---

## 2. Mobile, Visual & Keyboard Accessibility Checks

- [ ] **Mobile viewport (`390×844`):** Zero horizontal overflow (`scrollWidth <= innerWidth`) across the landing page, calculator, and open modal.
- [ ] **Mobile navigation drawer:** Opens via `Menu`, closes via close button/overlay/Escape, and links jump cleanly to sections.
- [ ] **Modal usability (desktop & mobile):**
  - [ ] Desktop shows two-column layout (pinned summary card + scheduler/contact form).
  - [ ] Mobile opens with the Estimate/Walkthrough Summary collapsed and expands cleanly without clipping or mid-word truncation.
  - [ ] Vertical Mon–Fri date wheel scrolls, snaps, and updates Arrival Windows; `Prev`/`Next` buttons work; month rollover (including Dec → Jan) advances correctly.
  - [ ] Sticky bottom bar updates live with chosen slot, total (or `Custom Quote at Walkthrough`), and smart CTA.
- [ ] **Keyboard & reduced motion:** Tab order reaches all interactive controls, `Escape` closes the modal, and `prefers-reduced-motion: reduce` disables smooth-scroll/transform animations.
- [ ] **All images have valid `alt` text** and self-hosted fonts load from same-origin only.

---

## 3. Residential & Commercial Quote Paths (Synthetic Data Only)

- [ ] **Residential / Move-In-Out / Airbnb (5-step flow):**
  - [ ] Step validation blocks advancing when required selections (Service Type, Residential Clean Tier / Move Property Type, 4 Home Info questions, Frequency) are missing.
  - [ ] Weekly & Per Turnover apply `$0` schedule fee; Bi-Weekly (`max($30, 12%)`), Monthly (`max($50, 20%)`), and One-Time (`max($65, 26%)`) scale properly.
  - [ ] All 6 active add-ons (including flat `$30` **Yes / No** Dishes with zero numerical value), Extra Living Room (`0–4`), and Extra Notes calculate cleanly with **zero customer-facing hours or `/hr` text**.
  - [ ] Overnight option remains hidden for Residential, Move-In-Out, and Airbnb.
- [ ] **Commercial & Offices (2-step walkthrough flow):**
  - [ ] Selecting Commercial skips directly to Step 2 of 2 (Commercial Frequency) and reveals the Commercial-only **Overnight** option.
  - [ ] No dollar prices or price badges appear anywhere (calculator summary, Step 4 cards, modal recap, mobile toggle, sticky footer, emails, `.ics`); displays **`Custom Quote at Walkthrough`**.
  - [ ] Selecting Overnight displays the Mon–Fri night windows (`6–10 PM`, `9 PM–1 AM`, `11 PM–3 AM`) and owner-confirmation call notice.

---

## 4. Intake Success, Failure & Non-JS Behavior

- [ ] **Live contact validation:** Green checkmarks appear on valid First Name, Last Name, 10-digit US Phone, and Email; invalid/disposable domains or URLs are rejected.
- [ ] **Success path (local synthetic test / authorized staging test):** Returns Reference ID (`SPS-...`), confirmation card, downloadable `.ics`, upgrade/add-only Edit Request mode (locked date/time & identity, 24-hour cutoff), and two-tap Cancel Appointment / Skip This Single Visit control (`>24h`, locked inside 24h).
- [ ] **Fail-closed path (unconfigured provider `503` or dispatch error `502`):** Shows `ACTION REQUIRED` banner (never a fake confirmation), Retry button, `.ics` download, and a scrubbed `mailto:` link containing **zero** owner Finish-Early URLs.
- [ ] **JavaScript disabled:** Zero `<form>`, `<textarea>`, `email`, or `tel` elements appear; phone number `(318) 564-4360` remains clearly visible.

---

## 5. Security & Post-Deployment Verification (Authorized Release Only)

*Note: The owner reported that an earlier live Vercel deployment, automated email delivery, and Google Calendar sync were verified externally. Re-run the checks below after pushing the latest revision:*

- [ ] Latest commit deployed to Vercel with `dist` output directory and zero conflicting dashboard header overrides.
- [ ] Required Vercel Environment Variables confirmed (`OWNER_NOTIFICATION_EMAIL`, `EMAIL_WEBHOOK_URL` or `RESEND_API_KEY`, `EMAIL_WEBHOOK_SECRET`, `FINISH_EARLY_SECRET`, `PUBLIC_SITE_URL`) and Google Apps Script deployed as version **`2026-12-v12`** (with matching `WEBHOOK_SECRET` Script Property).
- [ ] Run canonical HTTPS deployment verifier against the live origin:
  ```sh
  npm run security:verify -- https://www.smartsprosolutions.com
  ```
- [ ] Authorized live end-to-end test (separate from local synthetic checks):
  - [ ] One residential estimate request confirms owner email (with Finish-Early link), customer receipt email (with `/api/cancel-appointment` link and zero Finish-Early link), and Google Calendar hold.
  - [ ] One commercial walkthrough request confirms `Custom Quote at Walkthrough` with zero dollar signs in both emails and calendar event.
  - [ ] Test event cleaned up or released via `/api/finish-early` or `/api/cancel-appointment`.
- [ ] Hosting/account checklist in [docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md) (MFA, branch protection, secret scanning, SPF/DKIM/DMARC, retired old preview URLs) reviewed and current.
- [ ] Verification record updated in [docs/SECURITY-HANDOFF.md](docs/SECURITY-HANDOFF.md).
