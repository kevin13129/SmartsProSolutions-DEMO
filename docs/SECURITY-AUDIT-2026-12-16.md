# Security audit — December 16, 2026

Audited application revision: `2c5c562` (clean working tree at start). This audit adds documentation and an offline diagnostic only; application behavior and deployment settings are unchanged.

## Result

Five actionable findings: **two High, three Medium**. Existing tests pass, but they do not establish shared booking-state integrity or reliable delivery across all providers. The Apps Script authentication finding is conditional on the deployed configuration; account settings were not inspected.

| ID | Severity | Finding | Evidence |
| --- | --- | --- | --- |
| A1 | High, configuration-dependent | Documented Apps Script permits unsigned requests when its secret is missing | Auth helper executed locally with missing Script Property |
| A2 | High | Older edit tokens can undo upgrades on a fresh service instance | Locally reproduced price rollback |
| A3 | Medium | Concurrent identical submissions dispatch twice and create different references | Locally reproduced within one instance |
| A4 | Medium | Calendar failures still produce successful booking responses | Locally reproduced with stubbed provider failures |
| A5 | Medium | Resend customer-email failure is reported as success | Locally reproduced HTTP 500 from customer send |

## A1 — Require authentication at the Apps Script boundary

**Location:** [SECURITY-HANDOFF.md](SECURITY-HANDOFF.md), embedded `verifyWebhookAuth_` and `doPost`; [intake-service.mjs](../server/intake-service.mjs), lines 3105 and 3165.

The deployment instructions expose the script to “Anyone” while its verifier returns `true` if `WEBHOOK_SECRET` is absent. The local diagnostic passed an unsigned `finishEarly` action to this helper and received `true`. The deployed script and its Script Properties were not accessible to this audit, so production exposure is unconfirmed.

If this default is used, anyone who obtains the webhook URL bypasses the website's validation, throttling, and signed customer/owner tokens. The script accepts caller-supplied email recipients/content and calendar action data. This can enable spam sent by the owner's account, unauthorized calendar writes, and targeted deletion when a matching reference/date is known.

**Fix:** Fail closed when either side lacks its webhook secret; require a separately generated signing key for owner/customer tokens. Do not derive token secrets from a webhook URL (current fallback at server lines 859–869). The Apps Script verifier should authenticate the complete operation payload and reject replays. Currently its body signature covers only timestamp, action, and reference; the full-body signature in an HTTP header is not checked by the documented script. Keep the public availability read separate from authenticated writes.

**Acceptance:** Missing/invalid secrets, modified payloads, expired signatures, and replayed operation IDs cannot send mail or mutate the calendar. Verify secret presence without printing secret values.

## A2 — Enforce edit versions and price floors in shared durable state

**Location:** [intake-service.mjs](../server/intake-service.mjs), lines 3475–3483, 4314–4330, and 4794–4818; Apps Script `syncBookingCalendarEvent_` in the handoff.

The stale-token check compares the signed token's update count against `localBookings`, a process-local `Map`. A new instance has no record of a later upgrade. Calendar synchronization returns busy intervals, not the authoritative booking version or current price floor. The Apps Script updates an event's description/title without comparing an authoritative version.

**Local evidence:** Create a booking, upgrade it by adding an oven, then reuse the original token with a notes change and the original add-ons. The original instance rejects it with `409 STALE_UPDATE_TOKEN`. A fresh instance with the same signing key accepts it with `200`, reducing the verified total from **$419.87 to $357.99**. This probe uses injected transports and makes no real calendar changes.

Customers can thereby bypass the add-only floor and, across instances, reuse earlier edit counts. Rate limits, cancellation tombstones, and idempotency records also live in process-local maps and do not provide deployment-wide enforcement. Vercel supports concurrent function execution; instance memory cannot be the authoritative shared record. See [Vercel function limits](https://vercel.com/docs/functions/limitations).

**Fix:** Persist booking versions, current scope/price, cancellation state, and operation results. Validate and increment the version atomically before side effects. Use shared enforcement for abuse limits. If durable state is outside the project scope, keep online actions as requests requiring owner approval instead of promising automated booking guarantees.

**Acceptance:** Replay an old token through another instance and after a restart; both must reject it without changing the quote, sending updated receipts, or modifying calendar state.

## A3 — Reserve slots and idempotency keys before dispatch

**Location:** [intake-service.mjs](../server/intake-service.mjs), lines 4195–4214, 4619–4640, 4692, 4781, and 4840–4848.

The service checks conflicts and idempotency before awaiting mail dispatch, but records the booking and idempotency result afterward. No in-flight reservation protects that gap. The documented Apps Script has no script lock or atomic conflict check when creating a new booking.

**Local evidence:** Two simultaneous requests with the same body, IP, and idempotency key both return `200`; the transport runs **twice** and returns **two distinct booking references** for the same window. This occurs even within one service instance.

**Fix:** Atomically claim the operation ID and reserve the interval before sending notifications. Repeated requests must join the in-progress operation or return its recorded result. Reserve recurring occurrences consistently. A minimal Apps Script implementation could use a [script lock](https://developers.google.com/apps-script/reference/lock/lock-service) around a conflict check and durable operation record; a lock alone does not provide durable idempotency or delivery recovery.

**Acceptance:** Concurrent duplicates yield one operation, one reference, and one notification sequence; distinct requests for the same unavailable interval cannot both succeed. Repeat across independent instances.

## A4 — Separate calendar reservation from email delivery

**Location:** [intake-service.mjs](../server/intake-service.mjs), lines 3624–3731, 3028–3095, 3227–3232, and 4795; handoff `doPost` sends both emails before calendar synchronization.

Calendar reads silently fall back to local schedule state on errors. Successful emails satisfy the webhook response check even when `calendarSynced` and `calendarVerified` are false. The service then marks the local booking as remotely synchronized solely because the provider is `webhook`. Once remote sync is active, that local hold is omitted from effective busy intervals.

**Local evidence:** A provider reporting successful emails but failed calendar creation produces `200 success: true`; the next availability response has **zero busy intervals** for the otherwise empty mock calendar. A separate case with both calendar read and write failures also returns success. The existing Commercial Walkthrough test explicitly expects isolated calendar sync failures to succeed.

**Fix:** Require an authoritative reservation result before declaring calendar success. Persist partial delivery and calendar states and retry only incomplete operations. During an outage, return an explicit pending request or unavailable scheduling state. Avoid a blanket error followed by untracked retries after emails have already been sent.

**Acceptance:** Read outages, write failures, malformed availability responses, and partial provider success never produce an apparently reserved but immediately available slot. Recovery sends no duplicate confirmations.

## A5 — Check Resend customer delivery results

**Location:** [intake-service.mjs](../server/intake-service.mjs), lines 3133–3155.

The customer-email fetch response is ignored, network exceptions are swallowed, and the transport returns `delivered: true` as long as the owner send succeeds. The API says both parties were emailed despite a known customer-send failure. The webhook path checks this condition, so the two supported providers have different guarantees.

**Local evidence:** Stub the owner send as HTTP 200 and the customer send as HTTP 500. Both calls occur, yet intake returns **`200 success: true`**.

**Fix:** Check both provider responses, persist their separate outcomes, and retry only missing notifications. Clearly distinguish provider acceptance from final email delivery; use provider delivery events if delivered-to-inbox status is required.

**Acceptance:** Customer-send HTTP failures and timeouts produce a recoverable partial state without claiming successful delivery or resending already completed notifications.

## Verification and limits

- `npm run build`: **23/23 tests passed**, 25 approved public files built. No runtime npm dependencies appear in the lockfile.
- `npm run test:browser`: **six PASS outputs**, including calculator/mobile behavior, CSP attack blocking, JavaScript-disabled intake, finish-early/cancellation pages, and custom 404 behavior.
- `node scripts/security-audit-probes.mjs`: reproduced all five findings using synthetic data, fake transports, and the documented Apps Script auth helper. This script is a diagnostic, not a release acceptance test; exit code zero means the probes completed, not that security passed. No production secrets are read and no external messages or calendar actions occur.
- `npm run security:verify -- https://smarts-pro-solutions.vercel.app`: **passed** all 13 route/header checks and HTTP-to-HTTPS redirect. The checked private paths returned 404. This is a limited public deployment check, not proof of source-revision parity or provider configuration.
- `npm run security:verify -- https://www.smartsprosolutions.com`: **inconclusive** for HTTPS routes because every check returned HTTP 429; HTTP-to-HTTPS redirect passed. Initial sandbox network attempts failed before an approved network retry. No attempt was made to bypass the 429 response.
- Existing protections remain intact: server-side validation/pricing, request-size limits, signed token type separation, safe DOM rendering, restrictive CSP, no browser lead persistence, API no-store policy, and explicit public-file manifest.
- Not performed: live request submissions, owner/customer email delivery, real calendar modifications, Google/Vercel account configuration review, repository-history secret scanning, penetration testing of third-party infrastructure, or a full live owner acceptance job. Launch checklist items remain unchecked.

## Recommended order

1. Verify and enforce webhook authentication and independent signing keys.
2. Add shared authoritative booking versions, atomic reservations, and durable idempotency.
3. Model and recover calendar/email partial failures consistently.
4. Add regression tests for these failure scenarios, then complete the live acceptance checklist with owner-controlled test data.

Only the report, its verification record, and the offline probe were added. **No application fixes were made and nothing was deployed.**
