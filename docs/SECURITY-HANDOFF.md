# Security handoff: read this first

Last updated: **2026-12-16**. This is the quick entry point for future models and
developers. Detailed controls live in the linked baseline and roadmap; keep
those documents authoritative rather than duplicating their full requirements.

## Current state in one minute

- **Open audit findings (2026-12-16):** [Security audit](SECURITY-AUDIT-2026-12-16.md) records two High and three Medium issues: optional Apps Script authentication, cross-instance stale-token rollback, concurrent duplicate booking, calendar failure handling, and unchecked Resend customer delivery. Existing test passes do not establish shared-state or delivery guarantees. These findings are not fixed; application behavior is unchanged.
- The owner requested security foundations before customer-facing customization.
- Business pricing, intake & scheduling terms confirmed by the owner (2026-11-04 through 2026-11-26):
  - **No Online Payments & 50% Deposit Required In Person**: The business is **not** collecting online payments, deposits, or card details on the website (`onlinePaymentEnabled: false`), and all customer/owner notices clearly state that a **50% deposit is required in person** for the service.
  - **Customer Hours Hidden + Starting From Add-Ons + Flat `$30` Yes/No Dishes + Extra Living Room + Service Details**: Customer-facing UI, confirmation messages, automated owner/customer emails, and `.ics` descriptions remove all estimated hours and `/hr` labels, while keeping internal `durationMinutes`/`totalEstimatedHours` for calendar time-block checks. Step 2 includes an **Extra Living Room** stepper (`0–4`, `0.5 hr` weight, locked on edit). Step 5 includes **Extra Notes (Optional)** (`serviceDetails`, plain text `<= 500` chars with URL/phishing & payment-card guards) and 6 active add-ons (`fridge: $54.99`, `fridgeDouble: $64.99`, `oven: $61.88`, `dishes: $30.00` flat **Yes / No** toggle with zero numerical value, `windows: $35` sq-ft scaled whole-home toggle `0|1`, `powerWashWindows: $25/set` up to `30`), all cent-rounded on client and server and protected by non-downgrade floors (`400 DOWNGRADE_NOT_PERMITTED`).
  - **Customer Self-Cancellation & Recurring Single-Visit Skip (`/api/cancel-appointment`, `kind: 'customer_cancel'`)**: Confirmed bookings receive a domain-separated HMAC-signed `cancelToken` (`kind: 'customer_cancel'`, rejected by `/api/finish-early` and `updateToken`) included in both the confirmation receipt screen (`#confirmed-cancel-zone`) and customer confirmation email (`/api/cancel-appointment?token=...`, zero-mutation on `GET`, two-tap confirmation on `POST`). One-time/turnover/overnight bookings can be canceled online anytime **more than 24 hours** before appointment start (`America/Chicago`); recurring bookings (`weekly`, `biweekly`, `monthly`) can skip **ONLY the single next upcoming visit** online (`>24h`, one active upcoming skip at a time via `409 SINGLE_SKIP_LIMIT_REACHED`, preserving all future recurring dates via `ev.deleteEvent()` only). Inside 24 hours (`400 CANCEL_WINDOW_CLOSED_24H`), or to cancel multiple dates or an entire recurring plan, customers are directed to call `(318) 564-4360`. Both owner and customer receive automated cancellation/skip confirmation emails, and fail-closed calendar dispatch prevents local/remote drift.
  - **Minimum Job & Stackable Specific Areas Add-On**: `$50` minimum job charge; `2,000 sq ft` 3B/2F Standard Clean anchors at `$250` Weekly and Deep Clean anchors at `$330` Weekly. **Specific Areas Add-On** (`Level 1–6` at `+$50/level`) stacks **on top of** the selected base service instead of replacing the base service or hiding property dimensions.
  - **Commercial Walkthrough Custom Quote (`Custom Quote at Walkthrough`)**:
    - For **Commercial & Offices** (`serviceCategory === 'commercial'`), both browser and server omit dollar price estimates and display **`Custom Quote at Walkthrough`** (`basePrice: 0`, `frequencySurcharge: 0`, `grandTotal: 0`, `customQuoteAtWalkthrough: true`, `priceDisplay: 'Custom Quote at Walkthrough'`), while preserving `durationMinutes: 180` for calendar window checks.
    - Step 2 of 2 (Commercial Frequency) shows cadence labels without dollar price tags (`Preferred`, `Every 2 Weeks`, `Multi-Day`, `Monthly`, `Single Visit`, `After-Hours`), and customers book their walkthrough appointment so the owner settles the price with them in person (with a 50% deposit required in person once finalized).
  - **Weekly-Anchor Hybrid Schedule Pricing (`2026-11-weekly-anchor-hybrid-v2`)**:
    - For non-commercial categories (`residential`, `moveinout`, `airbnb`), `weekly` (`+$0`) and `turnover` (`+$0`) keep the anchor baseline price.
    - Less frequent non-commercial schedules apply `Math.max(flatMin, Math.round(basePrice * pct))`: `biweekly` `max($30, 12%)`, `monthly` `max($50, 20%)`, and `onetime` `max($65, 26%)`. Server recalculates `frequencySurcharge` authoritatively and rejects any client-tampered `frequencySurcharge`.
  - **Commercial-Only Overnight Scheduling (`400 OVERNIGHT_COMMERCIAL_ONLY`)**:
    - An **Overnight** option appears exclusively when `serviceCategory === 'commercial'`, hidden and blocked for `residential`, `moveinout`, and `airbnb`.
    - Commercial Overnight opens three **Mon–Fri preset night windows** (`18:00-22:00` 6:00 PM – 10:00 PM, `21:00-01:00` 9:00 PM – 1:00 AM, and `23:00-03:00` 11:00 PM – 3:00 AM) as a **single tentative calendar slot** (`isRecurring: false`, midnight rollover handled in `.ics` `DTEND`, `endIso`, and post-midnight `/api/finish-early`), instructing the customer to contact the owner at `(318) 564-4360` / `smartsprosolutions@gmail.com` for access, keys, alarm codes, and final scope.
  - **Fixed Calendar Time Blocks & Estimated Cleaning Time**: All daytime weekday time blocks (`8:00 AM – 11:00 AM`, `11:00 AM – 2:00 PM`, `2:00 PM – 4:30 PM`) and Commercial overnight windows keep fixed boundaries on Google Calendar, `.ics` invites, and the website scheduler, isolated so daytime bookings do not block overnight slots and vice versa.
  - **In-Place Google Calendar Updates + Recurring Appointments + Customer Confirmation Emails**:
    - Selecting `weekly`, `biweekly`, or `monthly` creates a recurring Google Calendar series (`FREQ=WEEKLY`, `FREQ=WEEKLY;INTERVAL=2`, `FREQ=MONTHLY` in `.ics` `RRULE` and Apps Script `createEventSeries`) and projects recurring holds across the 2-month booking window. (`overnight` is single tentative, non-recurring.)
    - Confirmed bookings dispatch **two** separate emails: an owner notification email to `smartsprosolutions@gmail.com` (with Finish-Early control) and a separate customer confirmation email (`customerEmail`, with zero owner-only Finish-Early links).
    - Editing a booking via `updateToken` passes `previousReferenceCode`, `previousDate`, and `previousFrequency` so Apps Script (`2026-11-v6`) searches the target date window first (avoiding slow 430-day recurring-series scans), updates existing Google Calendar events and `CalendarEventSeries` **in place** (`setTitle()` / `setDescription()`) before removing duplicates whenever frequency and time are unchanged, uses **create-before-delete** if replacement is ever needed so an existing calendar event can never vanish, omits `.ics` from the owner email (since Apps Script syncs the owner's calendar directly, eliminating Gmail's `"Unable to load event"` card), and wraps calendar sync in an isolated `try/catch` so a calendar quirk after both emails already sent never triggers a false `"Email dispatch did not finish"` warning. `.ics` files use `METHOD:PUBLISH` (no conflicting `METHOD:REQUEST` self-invites).
  - **Same Reference ID, Locked Time Blocks, Anti-Abuse Upgrade Floor & 24-Hour Cutoff (`updateToken`)**:
    - Confirmed bookings receive an HMAC-signed `updateToken` (`kind: 'update'`) keeping the **exact same `referenceCode`** (`SPS-...`) across every edit and locking the customer's reserved appointment date and time block (`400 APPOINTMENT_TIME_LOCKED` on client and server; customers call `(318) 564-4360` to reschedule a day/time).
    - **Upgrade & Add Only Floor (`400 DOWNGRADE_NOT_PERMITTED`)**: Once an appointment is confirmed, customers can only add appliances, add Specific Areas levels (`+$50/level`), add Pet Detailing (`+$35`), or update notes. Base service tier (`Standard` vs `Deep` vs `Move-In/Out`), home dimensions (bedrooms, full/half baths, sq ft), schedule frequency, and already-confirmed add-ons are locked as a floor and cannot be lowered or removed online.
    - **24-Hour Last-Minute Edit Cutoff (`400 EDIT_WINDOW_CLOSED_24H`)**: Online edits lock 24 hours before the scheduled appointment start time in `America/Chicago` so a customer cannot make surprise last-minute scope changes right before the crew arrives.
    - **Customer Identity & Slot Hijacking Protection (`403 CUSTOMER_IDENTITY_LOCKED`)**: First Name, Last Name, Phone Number, and Email Address are locked (`readOnly`) in Edit Mode and cryptographically bound in `updateToken` (`emH`, `phH`, `nmH`). Unverified requests without a valid `updateToken` can never overwrite an existing slot even if they guess the customer's email (`409 SLOT_ALREADY_BOOKED`).
    - **Strict Token Domain Separation (`kind: 'finish_early'` vs `kind: 'update'`)**: `/api/finish-early` strictly requires `kind === 'finish_early'` (`400 INVALID_TOKEN_TYPE`), preventing a customer from passing their `updateToken` to the owner's Finish-Early endpoint to cancel or shorten a calendar block.
    - Verified `updateToken` edits are exempt from the strict `5 requests / 10 minutes` new-booking spam cap (guarded instead by a `10 / 10 min` edit burst cap and `5` max edits per booking), so real customers can add appliances multiple times without hitting `429` or `409` self-blocking, while unverified new submissions remain strictly capped by IP and email.
  - **Green `UPDATED` + Ordered Diff List + Blue `Reference ID` Owner Alerts & `[UPDATED APPOINTMENT]` Customer Receipts**:
    - Each `updateToken` embeds a compact non-PII snapshot (`snap`) of the prior service, Specific Areas add-on levels/details, home specs, add-ons, pets, notes hash, identity hashes (`emH`, `phH`, `nmH`), and total so edited bookings send owner emails to `smartsprosolutions@gmail.com` with green `UPDATED` status banners (`#16A34A` / `#DCFCE7`), a numbered **What Was Added / Updated** breakdown (`+ ADDED` / `UPDATED` items in green), blue `Reference ID` badges (`#1D4ED8` / `#DBEAFE`), and Finish-Early links.
    - Verified `updateToken` edits use overlap matching against remote Google Calendar (`gcal`) intervals so varying calendar event end times on the customer's locked date/window never trigger false `409 SLOT_ALREADY_BOOKED` errors.
    - Customers receive a reset `[UPDATED APPOINTMENT]` receipt email listing their additions/updates, `Previous Total`, `Updated Total`, all current options/add-ons, locked appointment date/time block, and `.ics` calendar attachment (with zero owner-only Finish-Early links).
  - **Fail-Closed Delivery Boundary & Zero-Leak Fallback**: If neither `RESEND_API_KEY` nor `EMAIL_WEBHOOK_URL` is configured (`503 EMAIL_PROVIDER_UNCONFIGURED`), if an Apps Script webhook returns HTML instead of JSON, or if Apps Script reports `customerEmailSent !== true` (`502 EMAIL_DISPATCH_FAILED`), `/api/estimate-request` fails closed with an `ACTION REQUIRED • AUTOMATED EMAIL INCOMPLETE` banner and a Retry button when no confirmed `updateToken` exists, and returns a scrubbed pre-addressed `mailto:` link (never containing owner-only Finish-Early URLs) and `.ics` calendar download.
    - **Proactive Booking-Loop, Replay, Injection & Webhook Hardening (`2026-12-01`)**: Online edits per booking are capped at `5` (`400 MAX_UPDATES_REACHED`) with tighter edit burst throttling (`10 / 10 min` per booking ref and per IP), replayed older `updateToken`s that try to roll back a confirmed upgrade are blocked (`409 STALE_UPDATE_TOKEN`), `specificAreasText` and `serviceDetails` enforce the same URL/phishing, payment-card, and `<`/`>` guards as contact notes, owner Finish-Early URLs always use `PUBLIC_SITE_URL` or the canonical production origin (never untrusted `Origin`/`X-Forwarded-Host`), API endpoints resolve client IPs from trusted Vercel edge headers (`x-vercel-forwarded-for` / `x-real-ip`), in-memory rate-limit/idempotency maps prune automatically, and Apps Script (`2026-12-v7`+) supports HMAC-SHA256 `webhookAuth` verification via `WEBHOOK_SECRET` Script Property matching Vercel's `EMAIL_WEBHOOK_SECRET`.
    - **Anti-Spam, Anti-Injection, Transport & Quota Hardening (`2026-12-08`)**: Shared `readBoundedBody(req)` streams raw HTTP bodies without invoking Vercel's lazy `req.body` getter first and fast-rejects oversized `Content-Length` headers (`413`); per-contact rate limiting canonicalizes `+tag` sub-addressing and Gmail dot aliases (`canonicalizeEmailForRateLimit`) and enforces a dedicated **per-phone rate limit** (`phone:<10-digits>`) to block mail-bombing and alias-rotation spam; no-op `updateToken` edits (`computeBookingChangeItems === 0`) are rejected (`400 NO_CHANGES_DETECTED`); `customer.notes` now blocks `<`/`>` HTML tags (preventing markup injection into Google Calendar event descriptions); all text inputs block Unicode Bidirectional override & zero-width spoofing characters (`U+200B–U+200F`, `U+202A–U+202E`, `U+2060–U+2069`, `U+FEFF`); URL/phishing detection blocks bare spam domains, obfuscated `[dot]` domains, and BBCode links while allowing `@domain` email mentions in notes; sensitive-secret detection rejects explicit SSNs and alarm/gate/keypad/lockbox codes (`400 SENSITIVE_DATA_REJECTED`); strict RFC 5321/5322 email syntax + expanded disposable domain blocking is enforced; `Sec-Fetch-Mode` (`no-cors`/`navigate`) and cross-site `Referer` fallbacks return `403`; `GET /api/calendar-availability` enforces per-IP rate limiting (`60/min`) and `15s` single-flight `doGet` cache deduplication (invalidated on mutations); `/api/finish-early` adds `<meta name="referrer" content="no-referrer">`, address-bar `?token=` scrubbing (`history.replaceState`), `2048`-byte token caps, and invalid-token probe throttling; `vercel.json` adds `X-Permitted-Cross-Domain-Policies: none`; `.vercelignore` excludes `public/`, `docs/`, and `.agents/`; and `scripts/preview.mjs` defaults to loopback `127.0.0.1` with framing disabled.
- Security and intake changes are implemented and tested locally. **Pending live Vercel deploy and Apps Script `Manage deployments` update to `2026-12-v12` on the owner's Google account.**

## What changed and where

| Area | Implementation and reason |
| --- | --- |
| Customer intake, locked-edit time UI & live calendar | `assets/js/booking-modal.js`, `assets/css/security.css`, `assets/js/calculator.js`, `assets/js/api.js`, and `index.html` enforce step-by-step completion before scheduling, present the Review Estimate & Pick a Time modal as a two-column desktop layout (pinned Estimate Summary receipt card on the left, scheduling + contact form on the right) with a mobile-collapsed Estimate Summary drawer (`#modal-recap-toggle`), an iOS-style vertical scroll-snap Mon–Fri date wheel (`#calendar-date-grid.calendar-date-wheel`, `#btn-wheel-prev`/`#btn-wheel-next`) paired beside Arrival Windows (perpetual current + next month rollover including December → next year & leap years), live green validation checkmarks (`document.createElementNS` SVGs) on valid First Name, Last Name, US Phone, and Email inputs, and a pinned sticky bottom bar (`#modal-sticky-footer`) displaying the chosen slot, total, and smart CTA. For Commercial walkthroughs (`serviceCategory === 'commercial'`), displays `Custom Quote at Walkthrough` without dollar price tags on Step 4 frequency cards or summary totals. Preserves Weekly-anchor hybrid pricing for non-commercial tiers, Commercial-only Overnight Mon–Fri night windows, stackable Specific Areas (`Level 1–6` with zero hour labels), Upgrade & Add Only floor, locked `readOnly` contact fields & locked appointment date/window on edit (`#calendar-locked-banner`), 24-hour `America/Chicago` edit cutoff, and honest delivery-failure fallback. Zero raw HTML sinks, `data:` CSS URLs, or inline styles. |
| Server intake, same-Ref edits, anti-abuse guards & `updateToken` | `server/intake-service.mjs`, `api/calendar-availability.mjs`, `api/estimate-request.mjs`, and `api/finish-early.mjs` enforce `docs/SECURITY-ROADMAP.md` Section 1 controls, calculate `WEEKLY_ANCHOR_HYBRID_PRICING` (`2026-11-weekly-anchor-hybrid-v2`) authoritatively (returning `Custom Quote at Walkthrough` / `grandTotal: 0` / `customQuoteAtWalkthrough: true` for Commercial walkthroughs), block non-commercial `overnight` requests (`400 OVERNIGHT_COMMERCIAL_ONLY`), handle midnight-crossing `DTEND`/`endIso` and post-midnight `/api/finish-early`, keep `overnight` single tentative (`isRecurring: false`), add Specific Areas (`+$50/level`) cleanly on top of the base service price, preserve the exact same `referenceCode` across verified edits while tracking `updateCount`, `previousTotal`, `previousFrequency`, and compact `snap` diffs, enforce Upgrade & Add Only (`400 DOWNGRADE_NOT_PERMITTED`), enforce the 24-hour edit cutoff (`400 EDIT_WINDOW_CLOSED_24H`), enforce customer identity hash binding (`403 CUSTOMER_IDENTITY_LOCKED`), block unverified same-email slot overwrites (`409 SLOT_ALREADY_BOOKED`), enforce strict `kind: 'finish_early'` vs `kind: 'update'` token separation (`400 INVALID_TOKEN_TYPE`), derive a deterministic HMAC fallback secret across serverless instances, reject date/window tampering (`400 APPOINTMENT_TIME_LOCKED`), highlight `UPDATED` + numbered `What Was Added / Updated` items in green and `Reference ID` in blue for owner emails, send `[UPDATED APPOINTMENT]` or `[TENTATIVE OVERNIGHT REQUEST]` customer receipts, scrub `finishEarlyUrl` strictly out of customer `fallbackMailtoUrl` drafts, fail closed when `customerEmailSent !== true` or HTML responses occur, and handle `/api/finish-early`. |
| Google Business Profile showcase & strict `frame-src 'none'` CSP | `index.html`, `assets/css/styles.css`, `vercel.json`, and `404.html` render a full-width static Google Business Profile card (`#google-profile`) with outbound `rel="noopener noreferrer"` links to the verified Google Business Profile (`https://share.google/qxRaiWqPZy8jyHRL2`) and zero map embeds or third-party map API calls, restoring strict `frame-src 'none'` across all CSP policies. |
| Legal, privacy, refund, cookie & 18+ policies | `index.html` includes an accessible `#legal-privacy-policies` footer drawer covering the Privacy & Data Minimization Policy, Terms of Service, strict No-Refunds Policy, Zero-Cookie / Zero-Tracker Policy, 18+ Age Policy, and Data Deletion / Email Opt-Out instructions (`smartsprosolutions@gmail.com` / `(318) 564-4360`). |
| Public files, hero video media & strict CSP | `security/public-files.json` and `scripts/build.mjs` publish the explicit static allowlist into `dist/`, including `assets/js/finish-early.js`, `assets/js/cancel-appointment.js`, and 3 compressed slow-motion hero MP4 clips (`assets/videos/hero-floor-mop.mp4`, `hero-table-wipe.mp4`, `hero-glass-clean.mp4`, audio stripped, `-movflags +faststart`). `vercel.json`, `index.html`, and `404.html` enforce narrow `media-src 'self'` (keeping `default-src 'none'`, `frame-src 'none'`, and zero external origins) and `Permissions-Policy: autoplay=(self)` for muted same-origin hero video playback with static image fallbacks. Server code (`server/`, `api/`, `.env.example`) and `.map` source maps are never copied into static `dist/` assets. |
| Automated security & compliance tests | `tests/security.test.mjs` and `scripts/browser-check.mjs` verify strict CSP compliance (`frame-src 'none'`, zero external script/connect/frame origins), static Google Business Profile link integrity, wizard gating, Weekly-anchor hybrid schedule scaling (`+0%`, `max($30, 12%)`, `max($50, 20%)`, `max($65, 26%)`, Airbnb `turnover` `$0`), Commercial walkthrough `Custom Quote at Walkthrough` pricing & non-price cadence badges, Commercial-only Overnight visibility & server fail-closed checks (`400 OVERNIGHT_COMMERCIAL_ONLY`), midnight-crossing `.ics` / post-midnight `/api/finish-early`, remote `doGet` overnight interval isolation, stackable Specific Areas (`+$50/level`, zero hour labels), Upgrade & Add Only floor, 24-hour edit cutoff, customer identity lock, unverified same-email overwrite rejection, token crossover rejection, same-Reference-ID preservation, `[UPDATED APPOINTMENT]` & `[TENTATIVE OVERNIGHT REQUEST]` email/receipt flows, scrubbed `fallbackMailtoUrl`, vertical date wheel stepping, mobile collapsible estimate summary, live contact validation checkmarks, sticky modal summary bar, and `/api/finish-early`. |

## Verification record

- Audit verified (`2026-12-16`, application revision `2c5c562`): `npm run build` passed 23/23 tests and built 25 public files; `npm run test:browser` emitted six PASS results. `node scripts/security-audit-probes.mjs` reproduced the five findings offline. Read-only `security:verify` passed all 13 route/header checks and HTTPS redirect on `https://smarts-pro-solutions.vercel.app`; the custom domain returned HTTP 429 on HTTPS checks, so its live protections remain unverified (HTTP redirect passed). No production messages, calendar mutations, application fixes, or deployments were performed. See the [audit report](SECURITY-AUDIT-2026-12-16.md) for scope and evidence; launch acceptance items remain unchecked.
- Locally verified (`2026-12-14`, Flat `$30` Yes/No Dishes toggle & Customer Self-Cancellation / Recurring Single-Visit Skip `/api/cancel-appointment`) via `node --check assets/js/*.js server/*.mjs api/*.mjs scripts/*.mjs`, `npm run build` (`23/23` unit & security tests passing + `25` approved public files built in `dist/` including `assets/js/cancel-appointment.js`), and `npm run test:browser` (`5/5` headless Chrome CDP suites passing with zero CSP violations), covering: binary `No`/`Yes` Dishes toggle priced at flat `$30.00` with zero numerical quantity text across Step 5, modal recap, inline edit panel, update diffs (`Added Dishes (+$30.00)`), and owner/customer emails (`400 INVALID_ADDON_COUNTS` on `dishes > 1`), domain-separated HMAC-signed `cancelToken` (`kind: 'customer_cancel'`, rejected on `/api/finish-early` and `updateToken`), zero-mutation `GET /api/cancel-appointment` strict-CSP page (`<meta name="referrer" content="no-referrer">`, address-bar `?token=` scrubbing, zero `<form>`, two-tap `POST` confirm), same-session booking confirmation receipt cancellation controls (`#confirmed-cancel-zone`), server-clock `America/Chicago` 24-hour cutoff (`400 CANCEL_WINDOW_CLOSED_24H`), one-time full cancellation vs. recurring single-upcoming-visit skip (`clearSingleDay: true`, `cancelSeries: false`, `ev.deleteEvent()` only in Apps Script `2026-12-v12`, preserving all future recurring dates, one active upcoming skip at a time via `409 SINGLE_SKIP_LIMIT_REACHED`), fail-closed `502 OUTDATED_CALENDAR_SCRIPT` / `CALENDAR_SYNC_FAILED` before mutating local availability, canceled-booking edit lock (`409 BOOKING_CANCELED`), and owner + customer automated cancellation/skip emails with zero owner Finish-Early URLs in customer emails.
- Locally verified (`2026-12-14`, Website-scoped pen-test hardening: ReDoS-proof `O(n)` card scanner, Web Crypto CSPRNG idempotency keys, Unicode `NFKC` / case-folding normalization, direct-socket IP-spoofing guard, smuggling header conflict block, & `/api/*` edge `no-store` cache rules) via `npm run build` (`22/22` unit & security tests passing + `24` approved public files built in `dist/`) and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: replacement of nested-quantifier payment-card regexes with linear-time `hasLinearPaymentCardDigits` in `server/intake-service.mjs` and `assets/js/booking-modal.js`, removal of `Math.random()` fallback in `assets/js/api.js` (`crypto.randomUUID()` / `crypto.getRandomValues()`), Unicode `NFKC` + Turkish dotted-`İ` `\u0307` stripping across `canonicalizeEmailForRateLimit`, `hashContactIdentityField`, `containsPhishingOrUrlLinks`, and `looksLikePaymentCard`, `hasDangerousKeys` check on decoded signed token payloads, `resolveClientIp` proxy-header trust boundary & `::ffff:` IPv4 canonicalization, `readBoundedBody` conflicting `Content-Length` + `Transfer-Encoding` / duplicate `Content-Length` rejection, and explicit `/api/(.*)` `Cache-Control: no-store` + `CDN-Cache-Control: no-store` headers in `vercel.json` and `api/*.mjs`.
- Locally verified (`2026-12-12`, Canceled-booking resurrection block, 2-hour `updateToken` edit session timeout, single-day recurring occurrence cancellation guard, legacy Apps Script `Version 5` wire protection, recurring future-date picker, & remote-first calendar sync rollback) via `npm run build` (`21/21` unit & security tests passing + `24` approved public files built in `dist/`) and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: `canceledBookings` tombstone + remote `remoteBusyIntervals` pre-flight check + Apps Script `2026-12-v11` `BOOKING_CANCELED_OR_REMOVED` pre-email check (`409 BOOKING_CANCELED`, zero resurrected series/events, zero `[UPDATED]` emails, client `updateToken` revocation & `"Start New Estimate Request"` lock state), 2-hour post-confirmation `sessionExp` timeout (`400 EDIT_SESSION_EXPIRED`), wire-level `clearSingleDay: true` + `releaseAll: false` on single-day `/api/finish-early` clears so legacy Apps Script deployments (`Version 5`–`v8`) can never trigger `ser.deleteEventSeries()`, fail-closed `502 OUTDATED_CALENDAR_SCRIPT` / `CALENDAR_SYNC_FAILED` before mutating `localBookings` / `earlyReleaseOpenings` / `remoteBusyIntervals` (zero local/remote availability drift on webhook error), and 180-day recurring Finish-Early token TTL + `#finish-early-target-date` occurrence selector (`targetDate` validated strictly against `isRecurringOccurrenceDate` with `400 INVALID_TARGET_DATE` rejection).
- Locally verified (`2026-12-08`, Direct Google Calendar email links, cached-browser 24-hour edit cutoff hardening, & single-day vs. cancel-entire-series Finish-Early protection) via `node --check assets/js/*.js server/*.mjs api/*.mjs`, `npm run build` (`19/19` unit & security tests passing + `24` approved public files built in `dist/`), and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: direct `https://calendar.google.com/calendar/r/day/...` owner button/link and pre-filled `https://calendar.google.com/calendar/render?action=TEMPLATE&...` customer button/link (with `ctz=America/Chicago`, midnight rollover support, recurring `RRULE`, and zero Finish-Early/token leakage) in `server/intake-service.mjs`, verified server-clock 24-hour lock (`400 EDIT_WINDOW_CLOSED_24H`), locked date/time (`400 APPOINTMENT_TIME_LOCKED`), unverified same-slot overwrite block (`409 SLOT_ALREADY_BOOKED`), client-side cached-tab auto-lock (`handleEstimateSubmit` guard, `serverCutoffLocked` handling, `focus`/`visibilitychange`/poll snap-back, and left recap card pinning strictly to the server-verified confirmed receipt in `assets/js/booking-modal.js`), and single-day-only Finish-Early / **Clear This Day's Slot Only** (`ev.deleteEvent()` / `skippedDates` / `dateEndOverrides` matched strictly by exact `YYYY-MM-DD` including exact year so future recurring weeks, months, or years are never erased) paired with an explicit two-tap **Cancel Entire Series (All Future Dates)** button (`mode: 'cancel_series'`, `ser.deleteEventSeries()` in Apps Script `2026-12-v9`).
- Locally verified (`2026-12-08`, Red 24-hour edit cutoff policy notice in final checkout walkthrough) via `node --check assets/js/*.js server/*.mjs api/*.mjs`, `npm run build` (`18/18` unit & security tests passing + `24` approved public files built in `dist/`), and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: dynamic red `#calendar-edit-cutoff-notice` banner below the selected date/time and red `#intake-cutoff-policy-note` reminder above final submit in `assets/js/booking-modal.js` / `assets/css/security.css` (strict CSP, zero inline styles, `document.createElementNS` icon), clearly showing the exact `America/Chicago` 1-day (24-hour) edit lock cutoff date/time or immediate lock when a customer selects an appointment within 24 hours.
- Locally verified (`2026-12-08`, Organizing per Area & Specific Areas Add-On removal + stale `laundry` client key fix) via `node --check assets/js/*.js server/*.mjs api/*.mjs`, `npm run build` (`18/18` unit & security tests passing + `24` approved public files built in `dist/`), and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: complete removal of **Organizing per Area** (`organizing`, `#addon-item-organizing`) and **Specific Areas Add-On** (`#step5-specific-areas-block`, Priority Focus Levels 1–6) from Step 5 UI, booking modal edit panel, client calculator/API payloads, and server pricing/validation/diffs/emails (now rejecting `addons.organizing` with `400 INVALID_ADDONS`, `scopeMode: 'specific'` with `400 INVALID_SCOPE_MODE`, and `specificAreasText`/`specificHours` with `400 INVALID_QUOTE_FIELDS` fail-closed), plus removal of the stale `laundry` field from `assets/js/api.js` request payloads while preserving **Extra Notes (Optional)** (`#input-service-details`) and the 6 remaining Step 5 add-ons.
- Locally verified (`2026-12-08`, Estimate clarity, ambient glow/motion, all-times flexible policy & 30-min Finish-Early buffer) via `node --check assets/js/*.js server/*.mjs api/*.mjs`, `npm run build` (`18/18` unit & security tests passing + `24` approved public files built in `dist/`), and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: tightened scannable Estimate copy across wizard steps/summary/modal, explicit all-times flexible arrival window policy wording (morning, midday, afternoon, overnight — no single-slot ambiguity), CSS-class-only reactive ambient glowing lights in `#calculator` & compositor-only interactive motion with `prefers-reduced-motion: reduce`, and the automatic **30-minute Finish-Early heads-up buffer** (`FINISH_EARLY_BUFFER_MINUTES = 30`, rounded up to clean 15-min marks) that unlocks post-finish same-day windows (e.g. `10:24 AM + 30 min = 10:54 AM → 11:00 AM – 2:00 PM`) and emits server-validated dynamic 3-hour early-opening slots (e.g. `9:24 AM + 30 min = 9:54 AM → 10:00 AM – 1:00 PM`) while rejecting arbitrary forged slot strings (`400 INVALID_ARRIVAL_WINDOW`) and blocking bookings inside the 30-min buffer (`400 SAME_DAY_CUTOFF`).
- Locally verified (`2026-12-08`, pricing/calendar/Finish-Early update) via `node --check assets/js/*.js server/*.mjs api/*.mjs`, `npm run build` (`17/17` unit & security tests passing + `24` approved public files built in `dist/`), and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering: complete Laundry add-on removal (`400 INVALID_ADDONS`), square-footage parallel scaling (`1 + ((sqft - 1000) / 500) * 0.25`, base `$35`) for whole-home Interior Windows (`0|1`) and Pet Detailing (`0|1`), Weekly-priority schedule surcharges (`2026-12-weekly-anchor-sqft-addons-v3`: Weekly `+$0`, Bi-Weekly `max($30, 15%)`, Monthly `max($55, 25%)`, One-Time `max($70, 30%)`), flexible arrival window policy wording across UI and owner/customer emails, live Shreveport Central Time clock sync (`America/Chicago`) with same-day weekday booking (`SAME_DAY_LEAD_MINUTES = 120`, `400 SAME_DAY_CUTOFF`, `CUTOFF_PASSED` slot states, 30-second live modal auto-polling), and verified-owner `/api/finish-early` token verification before rate limiting (`30 / 10 min`, overridable via `FINISH_EARLY_RATE_LIMIT_MAX`, vs `10 / 10 min` for invalid tokens) plus the custom 15-minute end-time picker (`mode: 'custom'`, `400 INVALID_CUSTOM_END_TIME`).
- Locally verified (`2026-12-08`) via `npm audit --omit=dev` (`0` vulnerabilities, `0` external runtime dependencies), `npm run build` (`16/16` unit & security tests passing + `24` approved public files built in `dist/`), and `npm run test:browser` (`4/4` headless Chrome CDP suites passing with zero CSP violations), covering Vercel lazy `req.body` getter safety, `+tag` & Gmail dot-alias canonical contact rate limiting, per-phone rate limiting, `NO_CHANGES_DETECTED` no-op update rejection, `customer.notes` HTML tag blocking, Unicode Bidi/zero-width spoofing rejection, bare-domain/`[dot]`/BBCode phishing link rejection, alarm/gate code & SSN rejection, `Sec-Fetch-Mode` & `Referer` origin checks, `/api/calendar-availability` rate limiting & `15s` webhook cache deduplication, `/api/finish-early` `no-referrer` meta + URL token scrubbing + invalid-probe throttling, `X-Permitted-Cross-Domain-Policies: none`, loopback preview defaults, and `.vercelignore` boundary exclusions.
- Locally verified (`2026-12-03`) via `npm run build` (`15/15` tests + `24` approved public files built in `dist/` including compressed slow-motion hero MP4s and `media-src 'self'` CSP), `npm run test:browser` (all 4 Chrome CDP checks passing with zero CSP violations and `200`/`206` same-origin asset checks), and Chrome CDP live playback + error-fallback + screenshot inspection at `1440×1000`, `820×1024`, and `390×844`.
- Locally verified (`2026-12-01`) via `node --check assets/js/*.js server/*.mjs api/*.mjs`, `npm audit --omit=dev` (`0` vulnerabilities, `0` external runtime dependencies), `npm run build`, and `CHROME_PATH=/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell npm run test:browser`, including `METHOD:PUBLISH` `.ics` generation, Commercial Walkthrough edit + notes update flow, `MAX_UPDATES_REACHED` (5-edit cap), `STALE_UPDATE_TOKEN` replay block, `specificAreasText` phishing/card/tag rejection, canonical Finish-Early link host-poisoning guard, `resolveClientIp` proxy header handling, and signed `webhookAuth` payload verification.
- Documentation aligned (`2026-11-28`): Updated `AGENTS.md`, `README.md`, `SECURITY.md`, added root `DESIGN.md` and `LAUNCH.md`, and added top handoff pointers to historical `docs/SECURITY-BASELINE.md` and `docs/SECURITY-ROADMAP.md` (all kept outside `security/public-files.json` / `dist/`).
- Live verification status: On `2026-12-14`, the owner confirmed Google Apps Script `2026-12-v11` was deployed live on their Google account. The latest repo-side updates (flat `$30` Yes/No Dishes toggle, customer self-cancellation / recurring single-visit skip via `/api/cancel-appointment`, canceled-booking resurrection guard, 2-hour `updateToken` session timeout, and website-scoped pen-test hardening) are **code present and tested locally**; committing/pushing to GitHub/Vercel and updating Google Apps Script (`Manage deployments -> New version`) to **`2026-12-v12`** remain **pending live deployment** (see `LAUNCH.md`).

## Configuring automated email & bidirectional Google Calendar in Vercel

1. **Option A — Free Gmail + Live Google Calendar Sync via Google Apps Script (`EMAIL_WEBHOOK_URL`)**:
   - In the business's `smartsprosolutions@gmail.com` Google account, open `script.google.com`, open your Smarts Pro project, and replace `Code.gs` with this Web App script:
     ```javascript
     const TZ = 'America/Chicago';

     function doGet(e) {
       const cal = CalendarApp.getDefaultCalendar();
       const now = new Date();
       const end = new Date(now.getTime() + 65 * 24 * 60 * 60 * 1000);
       const events = cal.getEvents(now, end);
       const busyIntervals = events
         .filter(function (ev) { return !ev.isAllDayEvent(); })
         .map(function (ev) {
           const s = ev.getStartTime();
           const f = ev.getEndTime();
           const date = Utilities.formatDate(s, TZ, 'yyyy-MM-dd');
           const endDate = Utilities.formatDate(f, TZ, 'yyyy-MM-dd');
           const startH = Number(Utilities.formatDate(s, TZ, 'H'));
           const startM = Number(Utilities.formatDate(s, TZ, 'm'));
           const endH = Number(Utilities.formatDate(f, TZ, 'H'));
           const endM = Number(Utilities.formatDate(f, TZ, 'm'));
           let endMinutes = endH * 60 + endM;
           if (endDate !== date) {
             endMinutes += 1440;
           }
           return {
             date: date,
             startMinutes: startH * 60 + startM,
             endMinutes: endMinutes
           };
         });
       return ContentService
         .createTextOutput(JSON.stringify({ ok: true, scriptVersion: '2026-12-v12', busyIntervals: busyIntervals }))
         .setMimeType(ContentService.MimeType.JSON);
     }

     function collectMatchingEvents_(events, refs, seenSeriesIds, seenEventIds, matches, maxInspect) {
       const limit = maxInspect ? Math.min(events.length, maxInspect) : events.length;
       for (let k = 0; k < limit; k++) {
         const ev = events[k];
         try {
           const t = ev.getTitle() || '';
           let hasRef = false;
           let desc = '';
           for (let r = 0; r < refs.length; r++) {
             if (t.indexOf(refs[r]) !== -1) {
               hasRef = true;
               break;
             }
           }
           if (!hasRef) {
             desc = ev.getDescription() || '';
             for (let r = 0; r < refs.length; r++) {
               if (desc.indexOf(refs[r]) !== -1) {
                 hasRef = true;
                 break;
               }
             }
           }
           if (!hasRef) continue;
           if (!desc) desc = ev.getDescription() || '';

           if (ev.isRecurringEvent()) {
             const series = ev.getEventSeries();
             const seriesId = series ? series.getId() : '';
             if (series && (!seriesId || !seenSeriesIds[seriesId])) {
               if (seriesId) seenSeriesIds[seriesId] = true;
               matches.push({
                 isSeries: true,
                 id: seriesId,
                 series: series,
                 event: ev,
                 title: t,
                 description: desc
               });
             }
           } else {
             const evId = ev.getId ? ev.getId() : '';
             if (!evId || !seenEventIds[evId]) {
               if (evId) seenEventIds[evId] = true;
               matches.push({
                 isSeries: false,
                 id: evId,
                 series: null,
                 event: ev,
                 title: t,
                 description: desc
               });
             }
           }
         } catch (err) {
           // Ignore inaccessible event
         }
       }
     }

     function findMatchingBookingItems_(cal, refCodes, dateHints) {
       const refs = [];
       for (let r = 0; r < refCodes.length; r++) {
         const code = String(refCodes[r] || '').trim();
         if (code && refs.indexOf(code) === -1) refs.push(code);
       }
       if (refs.length === 0) return [];

       const seenSeriesIds = {};
       const seenEventIds = {};
       const matches = [];

       // 1. Fast path: inspect the exact target date window (+/- 1 day) first.
       // Avoids scanning 400+ days of weekly recurring occurrences and prevents CalendarApp burst throttling.
       const seenDates = {};
       for (let d = 0; d < dateHints.length; d++) {
         const iso = String(dateHints[d] || '').trim();
         if (!iso || seenDates[iso]) continue;
         seenDates[iso] = true;
         const baseMs = new Date(iso + 'T12:00:00Z').getTime();
         if (!isNaN(baseMs)) {
           const dayStart = new Date(baseMs - 24 * 60 * 60 * 1000);
           const dayEnd = new Date(baseMs + 24 * 60 * 60 * 1000);
           const dayEvents = cal.getEvents(dayStart, dayEnd);
           collectMatchingEvents_(dayEvents, refs, seenSeriesIds, seenEventIds, matches, 0);
         }
       }

       if (matches.length > 0) {
         return matches;
       }

       // 2. Bounded fallback search only if the event was manually moved off its original date.
       const searchStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
       const searchEnd = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000);
       for (let r = 0; r < refs.length; r++) {
         const hits = cal.getEvents(searchStart, searchEnd, { search: refs[r] });
         collectMatchingEvents_(hits, refs, seenSeriesIds, seenEventIds, matches, 20);
         if (matches.length > 0) break;
       }
       return matches;
     }

     function deleteMatchedItems_(items, excludeId) {
       let count = 0;
       for (let i = 0; i < items.length; i++) {
         const item = items[i];
         if (excludeId && item.id && item.id === excludeId) continue;
         try {
           if (item.isSeries && item.series) {
             item.series.deleteEventSeries();
             count++;
           } else if (item.event) {
             item.event.deleteEvent();
             count++;
           }
         } catch (err) {
           // Already deleted
         }
       }
       return count;
     }

     function createBookingEventOrSeries_(cal, summary, startDt, endDt, freq, options) {
       if (freq === 'weekly') {
         const weeklyRule = CalendarApp.newRecurrence().addWeeklyRule();
         return cal.createEventSeries(summary, startDt, endDt, weeklyRule, options);
       } else if (freq === 'biweekly') {
         const biweeklyRule = CalendarApp.newRecurrence().addWeeklyRule().interval(2);
         return cal.createEventSeries(summary, startDt, endDt, biweeklyRule, options);
       } else if (freq === 'monthly') {
         const monthlyRule = CalendarApp.newRecurrence().addMonthlyRule();
         return cal.createEventSeries(summary, startDt, endDt, monthlyRule, options);
       }
       return cal.createEvent(summary, startDt, endDt, options);
     }

     function syncBookingCalendarEvent_(cal, data) {
       if (!data.appointment || !data.appointment.startIso || !data.appointment.endIso) {
         return { mode: 'skipped', deletedOldCount: 0, verifiedExists: false };
       }

       const startDt = new Date(data.appointment.startIso);
       const endDt = new Date(data.appointment.endIso);
       const updateNum = Number(data.updateCount || 0);
       const prefix = (data.isUpdated || data.previousReferenceCode)
         ? (updateNum > 1 ? '[UPDATED #' + updateNum + '] ' : '[UPDATED] ')
         : '';
       const summary = prefix + 'Smarts Pro Cleaning [' + data.referenceCode + ']';
       const freq =
         (data.recurrence && data.recurrence.frequency) ||
         (data.quote && data.quote.frequency) ||
         'onetime';
       const wantsRecurring = freq === 'weekly' || freq === 'biweekly' || freq === 'monthly';
       const descriptionText = 'Ref: ' + data.referenceCode + '\nFreq: ' + freq + '\n' + (data.textBody || '');
       const options = { description: descriptionText };

       const matches = findMatchingBookingItems_(
         cal,
         [data.referenceCode || '', data.previousReferenceCode || ''],
         [data.previousDate || '', data.appointment.preferredDate || '']
       );

       if (matches.length > 0) {
         const primary = matches[0];
         let prevFreq = String(data.previousFrequency || '').trim();
         if (!prevFreq && primary.description) {
           const m = primary.description.match(/^Freq:\s*([a-z]+)/m);
           if (m && m[1]) prevFreq = m[1];
         }
         const freqChanged = Boolean(prevFreq && prevFreq !== freq);

         let timeChanged = false;
         try {
           if (primary.event) {
             const startDiff = Math.abs(primary.event.getStartTime().getTime() - startDt.getTime());
             const endDiff = Math.abs(primary.event.getEndTime().getTime() - endDt.getTime());
             timeChanged = startDiff > 60000 || endDiff > 60000;
           }
         } catch (timeErr) {
           timeChanged = false;
         }

         // Update existing event/series IN PLACE first before cleaning any duplicate items.
         if (!freqChanged && !timeChanged && primary.isSeries === wantsRecurring) {
           try {
             if (primary.isSeries && primary.series) {
               primary.series.setTitle(summary);
               primary.series.setDescription(descriptionText);
             } else if (primary.event) {
               primary.event.setTitle(summary);
               primary.event.setDescription(descriptionText);
             }
             const extraDeleted = matches.length > 1 ? deleteMatchedItems_(matches.slice(1), primary.id) : 0;
             return { mode: 'updated_in_place', deletedOldCount: extraDeleted, verifiedExists: true };
           } catch (inPlaceErr) {
             // Fall through to create-before-delete replacement below
           }
         }
       }

       // Never resurrect a canceled or deleted appointment during an updateToken edit.
       if ((data.isUpdated || data.previousReferenceCode) && matches.length === 0) {
         return { mode: 'not_found_canceled', deletedOldCount: 0, verifiedExists: false };
       }

       // Create-before-delete replacement: guarantees the new calendar event/series exists
       // before any prior item is removed, so an update can never leave the calendar empty.
       const created = createBookingEventOrSeries_(cal, summary, startDt, endDt, freq, options);
       const createdId = created && created.getId ? created.getId() : '';
       const deletedCount = matches.length > 0 ? deleteMatchedItems_(matches, createdId) : 0;
       return {
         mode: matches.length > 0 ? 'replaced_create_first' : 'created',
         deletedOldCount: deletedCount,
         verifiedExists: Boolean(created)
       };
     }

     function hasActiveBookingOnTargetDate_(cal, refCodes, targetIso) {
       const iso = String(targetIso || '').trim();
       if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return true;
       const refs = [];
       for (let r = 0; r < refCodes.length; r++) {
         const code = String(refCodes[r] || '').trim();
         if (code && refs.indexOf(code) === -1) refs.push(code);
       }
       if (refs.length === 0) return true;
       const anchorUtc = new Date(iso + 'T12:00:00Z');
       const searchStart = new Date(anchorUtc.getTime() - 36 * 60 * 60 * 1000);
       const searchEnd = new Date(anchorUtc.getTime() + 36 * 60 * 60 * 1000);
       const events = cal.getEvents(searchStart, searchEnd);
       for (let i = 0; i < events.length; i++) {
         const ev = events[i];
         const evDateIso = Utilities.formatDate(ev.getStartTime(), TZ, 'yyyy-MM-dd');
         if (evDateIso !== iso) continue;
         const t = ev.getTitle() || '';
         const d = ev.getDescription() || '';
         for (let r = 0; r < refs.length; r++) {
           if (t.indexOf(refs[r]) !== -1 || d.indexOf(refs[r]) !== -1) {
             return true;
           }
         }
       }
       return false;
     }

     function constantTimeEqualsHex_(a, b) {
       const left = String(a || '').toLowerCase();
       const right = String(b || '').toLowerCase();
       if (!left || left.length !== right.length) return false;
       let diff = 0;
       for (let i = 0; i < left.length; i++) {
         diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
       }
       return diff === 0;
     }

     function verifyWebhookAuth_(data) {
       const secret = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET');
       if (!secret) return true; // Set WEBHOOK_SECRET in Project Settings -> Script Properties to enforce
       const auth = data && data.webhookAuth;
       if (!auth || typeof auth.ts !== 'string' || typeof auth.sig !== 'string') return false;
       const tsNum = Number(auth.ts);
       const nowSec = Math.floor(Date.now() / 1000);
       if (!isFinite(tsNum) || Math.abs(nowSec - tsNum) > 300) return false;
       const actionName = String(data.action || 'createBooking');
       const refCode = String(data.referenceCode || '');
       const msg = auth.ts + '.' + actionName + '.' + refCode;
       const sigBytes = Utilities.computeHmacSha256Signature(msg, secret, Utilities.Charset.UTF_8);
       let expectedHex = '';
       for (let i = 0; i < sigBytes.length; i++) {
         const b = (sigBytes[i] + 256) % 256;
         expectedHex += (b < 16 ? '0' : '') + b.toString(16);
       }
       return constantTimeEqualsHex_(auth.sig, expectedHex);
     }

     function doPost(e) {
       let data = null;
       try {
         data = JSON.parse((e && e.postData && e.postData.contents) || '');
       } catch (parseErr) {
         return ContentService
           .createTextOutput(JSON.stringify({
             ok: false,
             scriptVersion: '2026-12-v12',
             error: 'Malformed JSON webhook payload.'
           }))
           .setMimeType(ContentService.MimeType.JSON);
       }
       if (!data || typeof data !== 'object' || !verifyWebhookAuth_(data)) {
         return ContentService
           .createTextOutput(JSON.stringify({
             ok: false,
             scriptVersion: '2026-12-v12',
             error: 'Unauthorized webhook request.'
           }))
           .setMimeType(ContentService.MimeType.JSON);
       }

       const cal = CalendarApp.getDefaultCalendar();

       if (data.action === 'finishEarly') {
         const targetIso = String(data.date || '').trim();
         const refCode = String(data.referenceCode || '').trim();
         if (!/^\d{4}-\d{2}-\d{2}$/.test(targetIso) || !refCode) {
           return ContentService
             .createTextOutput(JSON.stringify({
               ok: false,
               updated: false,
               scriptVersion: '2026-12-v12',
               error: 'Missing date or referenceCode.'
             }))
             .setMimeType(ContentService.MimeType.JSON);
         }
         // Search +/- 36h around targetIso noon UTC so DST transitions never miss an event,
         // then strictly match the EXACT local YYYY-MM-DD (including exact year!) so single-day
         // clears or early finishes NEVER touch future weeks, months, or years.
         const anchorUtc = new Date(targetIso + 'T12:00:00Z');
         const searchStart = new Date(anchorUtc.getTime() - 36 * 60 * 60 * 1000);
         const searchEnd = new Date(anchorUtc.getTime() + 36 * 60 * 60 * 1000);
         const events = cal.getEvents(searchStart, searchEnd);
         for (let i = 0; i < events.length; i++) {
           const ev = events[i];
           const evDateIso = Utilities.formatDate(ev.getStartTime(), TZ, 'yyyy-MM-dd');
           if (evDateIso !== targetIso) continue;
           const title = ev.getTitle() || '';
           const desc = ev.getDescription() || '';
           if (title.indexOf(refCode) !== -1 || desc.indexOf(refCode) !== -1) {
             if (data.cancelSeries === true) {
               if (ev.isRecurringEvent()) {
                 const ser = ev.getEventSeries();
                 if (ser) ser.deleteEventSeries();
                 else ev.deleteEvent();
               } else {
                 ev.deleteEvent();
               }
               return ContentService
                 .createTextOutput(JSON.stringify({
                   ok: true,
                   updated: true,
                   scope: 'series_canceled',
                   scriptVersion: '2026-12-v12'
                 }))
                 .setMimeType(ContentService.MimeType.JSON);
             }
             if (data.clearSingleDay === true || (data.releaseAll === true && data.cancelSeries !== true)) {
               // Single-day clear ONLY: ev.deleteEvent() removes ONLY this exact YYYY-MM-DD
               // occurrence while preserving all future weekly, bi-weekly, monthly, or yearly dates.
               ev.deleteEvent();
               return ContentService
                 .createTextOutput(JSON.stringify({
                   ok: true,
                   updated: true,
                   scope: 'single_day_cleared',
                   scriptVersion: '2026-12-v12'
                 }))
                 .setMimeType(ContentService.MimeType.JSON);
             }
             // Single-day early finish: shortens ONLY this exact YYYY-MM-DD occurrence.
             ev.setTime(ev.getStartTime(), new Date(data.earlyEndIso));
             return ContentService
               .createTextOutput(JSON.stringify({
                 ok: true,
                 updated: true,
                 scope: 'single_day_shortened',
                 scriptVersion: '2026-12-v12'
               }))
               .setMimeType(ContentService.MimeType.JSON);
           }
         }
         return ContentService
           .createTextOutput(JSON.stringify({
             ok: true,
             updated: false,
             scriptVersion: '2026-12-v12'
           }))
           .setMimeType(ContentService.MimeType.JSON);
       }

       if (data.action === 'customerCancel') {
         const targetIso = String(data.date || '').trim();
         const refCode = String(data.referenceCode || '').trim();
         if (!/^\d{4}-\d{2}-\d{2}$/.test(targetIso) || !refCode) {
           return ContentService
             .createTextOutput(JSON.stringify({
               ok: false,
               updated: false,
               scriptVersion: '2026-12-v12',
               error: 'Missing date or referenceCode.'
             }))
             .setMimeType(ContentService.MimeType.JSON);
         }
         // Customer self-cancellation ALWAYS deletes ONLY the single exact YYYY-MM-DD event
         // via ev.deleteEvent() — NEVER deleteEventSeries() — so recurring future dates remain booked.
         const anchorUtc = new Date(targetIso + 'T12:00:00Z');
         const searchStart = new Date(anchorUtc.getTime() - 36 * 60 * 60 * 1000);
         const searchEnd = new Date(anchorUtc.getTime() + 36 * 60 * 60 * 1000);
         const events = cal.getEvents(searchStart, searchEnd);
         let deletedCount = 0;
         for (let i = 0; i < events.length; i++) {
           const ev = events[i];
           const evDateIso = Utilities.formatDate(ev.getStartTime(), TZ, 'yyyy-MM-dd');
           if (evDateIso !== targetIso) continue;
           const title = ev.getTitle() || '';
           const desc = ev.getDescription() || '';
           if (title.indexOf(refCode) !== -1 || desc.indexOf(refCode) !== -1) {
             ev.deleteEvent();
             deletedCount++;
           }
         }

         let ownerEmailSent = false;
         let ownerEmailError = '';
         if (data.ownerEmail && data.ownerEmail.to) {
           try {
             MailApp.sendEmail({
               to: data.ownerEmail.to,
               name: 'Smarts Pro Solutions',
               replyTo: data.ownerEmail.replyTo || '',
               subject: data.ownerEmail.subject,
               body: data.ownerEmail.textBody,
               htmlBody: data.ownerEmail.htmlBody
             });
             ownerEmailSent = true;
           } catch (ownerCancelErr) {
             ownerEmailError = String(ownerCancelErr && ownerCancelErr.message ? ownerCancelErr.message : ownerCancelErr);
           }
         }
         if (!ownerEmailSent) {
           return ContentService
             .createTextOutput(JSON.stringify({
               ok: false,
               updated: deletedCount > 0,
               scope: 'customer_single_day_canceled',
               ownerEmailSent: false,
               ownerEmailError: ownerEmailError || 'Owner cancellation alert failed.',
               customerEmailSent: false,
               scriptVersion: '2026-12-v12'
             }))
             .setMimeType(ContentService.MimeType.JSON);
         }

         let customerEmailSent = false;
         let customerEmailError = '';
         if (data.customerEmail && data.customerEmail.to) {
           try {
             MailApp.sendEmail({
               to: data.customerEmail.to,
               name: 'Smarts Pro Solutions',
               replyTo: data.customerEmail.replyTo || 'smartsprosolutions@gmail.com',
               subject: data.customerEmail.subject,
               body: data.customerEmail.textBody,
               htmlBody: data.customerEmail.htmlBody
             });
             customerEmailSent = true;
           } catch (custCancelErr) {
             customerEmailError = String(custCancelErr && custCancelErr.message ? custCancelErr.message : custCancelErr);
           }
         }

         return ContentService
           .createTextOutput(JSON.stringify({
             ok: true,
             updated: deletedCount > 0,
             deletedCount: deletedCount,
             scope: 'customer_single_day_canceled',
             ownerEmailSent: ownerEmailSent,
             customerEmailSent: customerEmailSent,
             customerEmailError: customerEmailError,
             scriptVersion: '2026-12-v12'
           }))
           .setMimeType(ContentService.MimeType.JSON);
       }

       // 0. If this is an online edit of a previously confirmed booking, verify the appointment
       //    has NOT been canceled or removed from Google Calendar BEFORE sending any emails
       //    or touching the calendar (prevents open confirmation tabs from resurrecting deleted bookings).
       if (data.isUpdated || data.previousReferenceCode) {
         let stillActive = true;
         try {
           const editDateIso = (data.appointment && data.appointment.preferredDate) || data.previousDate || '';
           stillActive = hasActiveBookingOnTargetDate_(
             cal,
             [data.referenceCode || '', data.previousReferenceCode || ''],
             editDateIso
           );
         } catch (checkErr) {
           // Tolerate transient CalendarApp read hiccups without blocking valid edits
           stillActive = true;
         }
         if (!stillActive) {
           return ContentService
             .createTextOutput(JSON.stringify({
               ok: false,
               code: 'BOOKING_CANCELED_OR_REMOVED',
               scriptVersion: '2026-12-v12',
               error: 'This appointment was canceled or removed from the schedule and can no longer be modified online.'
             }))
             .setMimeType(ContentService.MimeType.JSON);
         }
       }

       const customerIcsBlob = data.icsContent
         ? Utilities.newBlob(
             data.icsContent,
             'text/calendar; charset=UTF-8',
             data.icsFilename || 'smartspro-appointment.ics'
           )
         : null;

       // 1. Send Owner Notification Email (NO .ics attachment here because Step 3 syncs the owner's
       //    Google Calendar directly; avoids Gmail "Unable to load event" cards and duplicate invites).
       let ownerEmailSent = false;
       let ownerEmailError = '';
       try {
         MailApp.sendEmail({
           to: data.to || 'smartsprosolutions@gmail.com',
           name: 'Smarts Pro Solutions',
           replyTo: data.replyTo || '',
           subject: data.subject,
           body: data.textBody,
           htmlBody: data.htmlBody
         });
         ownerEmailSent = true;
       } catch (ownerErr) {
         ownerEmailSent = false;
         ownerEmailError = String(ownerErr && ownerErr.message ? ownerErr.message : ownerErr);
       }

       if (!ownerEmailSent) {
         return ContentService
           .createTextOutput(JSON.stringify({
             ok: false,
             scriptVersion: '2026-12-v12',
             referenceCode: data.referenceCode || '',
             ownerEmailSent: false,
             ownerEmailError: ownerEmailError,
             customerEmailSent: false,
             customerEmailError: 'Skipped because owner email failed.'
           }))
           .setMimeType(ContentService.MimeType.JSON);
       }

       // 2. Send Customer Confirmation / Updated Receipt Email (with METHOD:PUBLISH .ics attachment)
       let customerEmailSent = false;
       let customerEmailError = '';
       if (data.customerEmail && data.customerEmail.to) {
         try {
           MailApp.sendEmail({
             to: data.customerEmail.to,
             name: 'Smarts Pro Solutions',
             replyTo: data.customerEmail.replyTo || 'smartsprosolutions@gmail.com',
             subject: data.customerEmail.subject,
             body: data.customerEmail.textBody,
             htmlBody: data.customerEmail.htmlBody,
             attachments: customerIcsBlob ? [customerIcsBlob] : []
           });
           customerEmailSent = true;
         } catch (custErr) {
           customerEmailSent = false;
           customerEmailError = String(custErr && custErr.message ? custErr.message : custErr);
         }
       } else {
         customerEmailError = 'Missing customerEmail payload.';
       }

       // 3. Synchronize Owner Google Calendar inside an isolated try/catch so a transient calendar
       //    error never crashes doPost with an HTML error page after both emails already sent.
       let calResult = { mode: 'skipped', deletedOldCount: 0, verifiedExists: false, error: '' };
       try {
         calResult = syncBookingCalendarEvent_(cal, data);
       } catch (calErr) {
         calResult = {
           mode: 'error',
           deletedOldCount: 0,
           verifiedExists: false,
           error: String(calErr && calErr.message ? calErr.message : calErr)
         };
       }

       return ContentService
         .createTextOutput(JSON.stringify({
           ok: true,
           scriptVersion: '2026-12-v12',
           referenceCode: data.referenceCode || '',
           ownerEmailSent: ownerEmailSent,
           customerEmailSent: customerEmailSent,
           customerEmailError: customerEmailError,
           deletedOldCount: calResult.deletedOldCount || 0,
           calendarSynced: calResult.mode !== 'error',
           calendarSyncMode: calResult.mode,
           calendarSyncError: calResult.error || '',
           calendarVerified: Boolean(calResult.verifiedExists)
         }))
         .setMimeType(ContentService.MimeType.JSON);
     }
     ```
   - Click **Deploy -> Manage deployments -> Edit -> Version: New version** (keeping `Execute as: Me` and `Who has access: Anyone`) so your existing `EMAIL_WEBHOOK_URL` immediately serves the updated script (`2026-12-v12`).
   - **Recommended proactive lock-down**: Generate one random 32+ character string, save it in Vercel as `EMAIL_WEBHOOK_SECRET`, and save the exact same string in Apps Script (**Project Settings -> Script Properties -> Add script property -> `WEBHOOK_SECRET`**). Once set in both places, any direct request to your Apps Script URL without a valid 5-minute HMAC signature is rejected immediately. Also ensure `EMAIL_WEBHOOK_URL`, `FINISH_EARLY_SECRET` (random 32+ char string), and `PUBLIC_SITE_URL=https://www.smartsprosolutions.com` are saved in Vercel.
2. **Option B — Resend Transactional Email API (`RESEND_API_KEY`)**:
   - Set `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `OWNER_NOTIFICATION_EMAIL=smartsprosolutions@gmail.com`, and `FINISH_EARLY_SECRET` in Vercel.

## Commands for the next implementation

```sh
npm run build
npm run test:browser
npm run preview
```

After deploying to the canonical HTTPS origin:

```sh
npm run security:verify -- https://YOUR-DEPLOYED-HOST
```
