# Smarts Pro Solutions — Design Guide

This document records the current visual system, audience, layout patterns, and assets implemented in the SmartsProSolutions website so future AI assistants and developers maintain consistency without guessing.

> **Read before changing the interface:** Preserve brand tokens, self-hosted fonts, zero-inline-style CSS rules (`style-src-attr 'none'`), and mobile spacing conventions documented below.

---

## 1. Audience & Service Area

- **Business:** Smarts Pro Solutions (locally owned, founded in 2012)
- **Tagline:** *"Clean Spaces. Happier & Healthier Lives."*
- **Primary Service Area:** Shreveport & Bossier City, Louisiana — plus Barksdale AFB, Benton, Haughton, Stonewall, and Blanchard.
- **Target Audiences:**
  1. **Residential Homeowners** — recurring weekly/bi-weekly/monthly care, deep cleans, and one-time visits.
  2. **Move-In / Move-Out Clients** — houses, apartments, condos, and townhomes needing turnover/restoration cleaning.
  3. **Airbnb / Short-Term Rental Hosts** — recurring or per-turnover property readiness.
  4. **Commercial & Office Decision-Makers** — offices, medical suites, retail, and post-construction facilities seeking an on-site walkthrough quote (including optional after-hours / overnight Mon–Fri service).

---

## 2. Primary Visitor Actions (by Customer Type)

| Customer Type | Primary Action | Flow Summary | Pricing Framing |
| --- | --- | --- | --- |
| **Residential / Move-In-Out / Airbnb** | **Calculate Instant Quote** → **Pick Time & Send Estimate** | 5-step wizard (Service → Property Size & Clean Tier → 4-question Home Info → Frequency → Custom Add-Ons & Details) → Booking Modal → Mon–Fri slot + Contact Info | Transparent flat-rate estimate (Weekly anchor `$0` extra, `$50` minimum, `$35` pet fee, `"Starting from"` add-ons, Priority Focus Levels 1–6; **no estimated hours shown to customers**). |
| **Commercial & Offices** | **Calculate Instant Quote** → **Pick Walkthrough & Send Bid** | 2-step wizard (Service → Commercial Frequency preference incl. Overnight) → **Review Walkthrough & Pick a Time** modal → Day/Night slot + Contact Info | **`Custom Quote at Walkthrough`** everywhere (zero dollar totals or price badges; owner settles final quote on-site). |
| **Phone / Non-JS Visitors** | **Call (318) 564-4360** (Alt: `(318) 200-3782`) | Direct `tel:` / `mailto:smartsprosolutions@gmail.com` links in top bar, header, mobile drawer, modal notice, and footer | Mon–Fri, 8:00 AM – 4:30 PM business hours; **50% deposit required in person** (no online payments). |

---

## 3. Page Architecture & Responsive Layout

### Single-Page Section Order (`index.html`)
1. **Top Utility Bar** (desktop only; folds into mobile slide-out drawer): location, founded 2012, tagline, phone numbers, email.
2. **Sticky Site Header**: logo (`assets/images/logo-transparent.png`), 5 anchor links (`Services`, `Commercial`, `Checklist`, `Why Smarts Pro`, `Contact`), direct phone button, `Instant Estimate` CTA, static **Google Profile** link badge (`https://share.google/qxRaiWqPZy8jyHRL2`), and mobile `Menu` drawer button (`#mobile-nav-toggle`).
3. **Sleek One-Page Loader & Full-Bleed Isolated Video Hero**: On initial arrival, a minimal deep-navy brand loader (`#page-loader`, brand emblem + thin blue-to-green sweep bar + tagline) settles fonts and the primary hero visual cleanly (capped at 1.4s with a pure-CSS non-JS auto-dismiss failsafe and instant bypass under `prefers-reduced-motion: reduce`), then fades/lifts smoothly into the already-loaded one-pager. Behind the hero, an edge-to-edge compressed slow-motion cleaning video reel (`hero-floor-mop.mp4`, `hero-table-wipe.mp4`, `hero-glass-clean.mp4`, ~540–551 KB each, audio stripped, `-movflags +faststart`) runs on its own **isolated ambient loop** — hovering, focusing, or clicking any of the 4 service buttons never resets or interrupts video playback. Layered over high-resolution fallback photography (`sparkle-kitchen.jpg`, `hero-home.jpg`, `commercial-office.jpg`) and a deep-navy gradient backdrop, the hero automatically falls back to crisp photography if a client is on `slow-2g`/`2g` or `<0.7 Mbps` cellular, enables `Save-Data` or `prefers-reduced-motion`, blocks autoplay, or stalls/errors for more than 4 seconds. On desktop (`> 1024px`), a glossy translucent glassmorphism panel (`#hero-service-preview`) fills the right side of the hero and updates dynamically for whichever of the 4 left-hand services is hovered or focused; on tablet/mobile (`<= 1024px`), that right panel hides cleanly so the mobile hero stays compact and above the fold.
4. **Brand Strip**: trust/credential highlight band.
5. **Instant Cleaning Estimate (`#calculator`)**:
   - **Desktop:** 2-column grid — left step-by-step wizard card (`STEP X OF 5` or `STEP X OF 2` for Commercial) paired with a right sticky Live Quote / Walkthrough Summary card (`.quote-summary-card`).
   - **Mobile:** Stacks cleanly with full-width cards, 2-column frequency grids, and zero horizontal overflow (`390×844` verified).
6. **Services Showcase (`#services`)**: interactive capability selector tabs + photo cards (Residential, Commercial, Deep/Move-In-Out).
7. **Commercial Banner (`#commercial`)**: dedicated commercial & post-construction callout with facility photo.
8. **What's Included Checklist (`#checklist`)**: room-by-room tier comparison tabs.
9. **Why Smarts Pro (`#why-us`)** & **Service Area Band**: trust pillars and Shreveport/Bossier coverage.
10. **Contact (`#contact`)** & **Google Business Profile Card (`#google-profile`)**: direct phone/email/scheduler actions plus a static outbound Google Profile card (no embedded Google Maps iframe, preserving strict `frame-src 'none'`).
11. **Footer**: 4-column link directory, accessible `<details id="legal-privacy-policies">` disclosure (Privacy, Terms, Payment/No-Refunds, Zero-Cookie, 18+, Data Deletion), copyright, and credit link.

### Review Estimate / Review Walkthrough Modal (`#booking-modal-overlay`)
- **Desktop (`>= 960px`):** Wide two-column modal (`max-width: 1020px`; `340px` pinned left summary card + flexible right scheduling and contact column).
- **Mobile (`<= 959px`):** Single-column layout with a collapsible top summary drawer (`#modal-recap-toggle`, collapsed by default to reduce clutter) and full-width stacked Commercial summary labels so nothing truncates or clips.
- **Step 1 — Pick a Day & Time:** Month tabs (current + next month rollover, including Dec → Jan and leap years), live refresh button, **iOS-style vertical scroll-snap Mon–Fri date wheel** (`#calendar-date-grid.calendar-date-wheel`) with `Prev`/`Next` buttons beside Arrival Windows (or Mon–Fri night windows for Commercial Overnight).
- **Step 2 — Contact Info:** Progressive-enhanced inputs (`First Name`, `Last Name`, `Phone`, `Email`, `Additional Notes`) with live green SVG validation checkmarks (`createElementNS`) as each field becomes valid.
- **Sticky Bottom Bar (`#modal-sticky-footer`):** Always displays chosen slot, live total (or `Custom Quote at Walkthrough`), and smart CTA (`Pick an Open Time` → `Continue to Contact` → `Send Estimate & Request Slot` / `Schedule Walkthrough`).
- **Spacing Rules (Recent Polish):** Stacked multi-line rows (`Policy`, Commercial `Walkthrough Pricing`, `Property Specs`, `Home Info`, `Specific Areas`, `Add-Ons & Pets`) align left across full card width; phone numbers in banners use non-breaking spaces to prevent area-code splits.

---

## 4. Brand Color Palette

Defined as CSS custom properties in `assets/css/styles.css` (`:root`) and derived from the client's logo and business card:

| Token | Hex / Value | Role |
| --- | --- | --- |
| `--navy-dark` | `#071E3D` | Deep hero/modal header & footer navy |
| `--navy-primary` | `#0B2545` | Headings and primary dark surface accents |
| `--blue-primary` | `#0066CC` | Brand action blue, focus rings, total highlights |
| `--blue-vibrant` | `#0077ED` | Hover accents |
| `--blue-light` | `#EBF5FF` | Subtle info banners and badges |
| `--cyan-accent` | `#00B4D8` | Secondary accent highlights |
| `--green-primary` | `#5EB133` | Primary conversion CTAs (green buttons) |
| `--green-vibrant` | `#6DC23B` | Hover & footer tagline highlight |
| `--green-dark` | `#3F8320` | Active selected slots & positive badges |
| `--green-light` | `#EBF7E5` | Selected/savings subtle backgrounds |
| `--text-main` | `#1E293B` | Body copy |
| `--text-muted` | `#64748B` | Secondary labels and helper text |
| `--bg-page` | `#F8FAFC` | Page canvas |
| `--bg-surface` | `#FFFFFF` | Cards and modal panels |
| `--border-light` | `#E2E8F0` | Hairline card borders |

*Overnight Commercial Special Request accent:* Warm amber banner/card state (`#FFFBEB` background, `#D97706`/`#FCD34D` border, `#78350F`/`#92400E` text in `assets/css/security.css`).

---

## 5. Typography (Self-Hosted Only)

All fonts are self-hosted in `assets/fonts/` (declared in `assets/css/fonts.css` with `font-display: swap`; OFL licenses and SHA-256 provenance recorded in `assets/fonts/provenance.json`). Never add external Google Fonts CDN links.

- **Headings (`h1`–`h6`, prices):** `Outfit` (weights `400–800`) with `tabular-nums` on prices, calendar dates, and time windows.
- **Body & UI Controls:** `Plus Jakarta Sans` (weights `400–800`), `16px` base size, `1.6` line-height.
- **Decorative Script Accent (`.script-font`):** `Caveat` (weights `600–700`).

---

## 6. Imagery & Visual References

All active images are local files under `assets/images/` (explicitly allowlisted in `security/public-files.json`):

| File | Current Use |
| --- | --- |
| `assets/images/logo-transparent.png` | Header & mobile drawer primary logo |
| `assets/images/favicon-s.png` | Browser favicon & Apple touch icon (`256×256`) |
| `assets/images/hero-home.jpg` | Hero fallback photo 2 & Residential Services card |
| `assets/images/sparkle-kitchen.jpg` | Hero default fallback/poster photo & Deep / Move-In-Out Services card |
| `assets/images/commercial-office.jpg` | Hero fallback photo 3, Commercial Services card & Commercial banner |
| `assets/videos/hero-floor-mop.mp4` | Hero slow-motion video clip 1 (`Hardwood Floors`, 960×540 H.264, muted, faststart) |
| `assets/videos/hero-table-wipe.mp4` | Hero slow-motion video clip 2 (`Surface Detail`, 960×540 H.264, muted, faststart, lazy-loaded) |
| `assets/videos/hero-glass-clean.mp4` | Hero slow-motion video clip 3 (`Glass & Bath`, 960×540 H.264, muted, faststart, lazy-loaded) |

---

## 7. Design & Content Roadmap (Owner Decisions Recorded)

- **Photography & aesthetic pass (planned):** Owner plans selective visual/aesthetic updates; keep current optimized images until replacement photos are supplied.
- **Unused assets & dead CSS cleanup (completed 2026-12-02):** Removed 5 unused reference PNGs (`business-card-full.png`, `services-card.png`, `logo-brand.png`, `logo-card.png`, `logo-mark.png`), removed dead `.construction-screen` and `.testimonials-section` CSS rules, compressed all 5 active images for fast mobile cellular loading, eliminated the CSS `@import` font waterfall, and added lazy-loading + static asset caching.
- **Local SEO & social share previews (planned next):** Expand Shreveport/Bossier City local SEO (`LocalBusiness` / `CleaningService` JSON-LD, OpenGraph & Twitter share cards, and service-area metadata) in a dedicated pass.
- **Footer credit link (confirmed keep):** Retain `"Made by https://builtforbusiness.net/"` in the production footer.
