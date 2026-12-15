import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Script, createContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { build, root, output, publicFiles, deployment, headers } from '../scripts/build.mjs';
import { createPreviewServer } from '../scripts/preview.mjs';
import {
  calculateAuthoritativeQuote,
  calculateSqftScaledAddonPrice,
  createIntakeService,
  getSqftScaleFactor,
  isSafeWebhookUrl,
  validateUsPhoneNanp,
  verifyEmailDomainHasMx
} from '../server/intake-service.mjs';

// Keep build-time unit tests hermetic even when webhook/API keys are set in the deployment environment
delete process.env.EMAIL_WEBHOOK_URL;
delete process.env.RESEND_API_KEY;

const read = file => readFile(resolve(root, file), 'utf8');

test('the browser boundary cleans legacy storage, rejects unvalidated legacy submitBooking, and models no-online-payment email/calendar dispatch', async () => {
  const removed = [];
  const records = new Map([['smartspro_leads_v1', 'legacy personal data'], ['unrelated', 'keep']]);
  const context = createContext({
    window: {},
    localStorage: { removeItem(key) { removed.push(key); records.delete(key); } },
    console: new Proxy({}, { get() { throw new Error('Unexpected logging'); } }),
    fetch() { throw new Error('Unexpected transmission during init'); }
  });
  new Script(await read('assets/js/api.js')).runInContext(context);
  const api = context.window.SmartsProBackend;
  const hostileInput = new Proxy({}, { get() { throw new Error('Personal data must not be read by legacy submitBooking'); } });
  const result = await api.submitBooking(hostileInput, hostileInput);
  assert.equal(result.success, false);
  assert.equal(result.code, 'INTAKE_UNAVAILABLE');
  assert.equal(result.referenceCode, undefined);
  assert.equal(api.intakeAvailable, true);
  assert.equal(api.onlinePaymentsEnabled, false);
  assert.equal(api.getLeads, undefined);
  assert.equal(api.exportLeadsCSV, undefined);
  assert.equal(api.config, undefined);
  assert.ok(Object.isFrozen(api));
  const dispatch = context.window.SmartsProDispatchFramework;
  assert.ok(Object.isFrozen(dispatch));
  const envelope = dispatch.buildJobEnvelope({
    state: { serviceCategory: 'residential', frequency: 'weekly' },
    calculation: { grandTotal: 200, estimatedHours: 4, frequencySurcharge: 0 }
  });
  assert.equal(envelope.pricingModel, 'WEEKLY_ANCHOR_HYBRID_PRICING');
  assert.equal(envelope.paymentPolicy, 'NO_ONLINE_PAYMENT_REQUIRED');
  assert.equal(envelope.onlinePaymentEnabled, false);
  assert.equal(envelope.frequencySurcharge, 0);
  assert.equal(envelope.recurringDiscountRate, 0);
  assert.equal(envelope.estimatedTotal, 200);
  assert.equal(envelope.adapters.calendarAvailabilityFeed, '/api/calendar-availability');
  assert.equal(envelope.adapters.ownerEmailAndCalendarDispatch, '/api/estimate-request');
  assert.equal(envelope.adapters.onlinePaymentCollection, 'DISABLED_BY_OWNER_POLICY');
  assert.deepEqual(removed, ['smartspro_leads_v1']);
  assert.deepEqual([...records], [['unrelated', 'keep']]);
});

test('unavailable browser storage never breaks initialization or fabricates confirmation', async () => {
  const context = createContext({ window: {} });
  Object.defineProperty(context, 'localStorage', { get() { throw new Error('Access denied'); } });
  new Script(await read('assets/js/api.js')).runInContext(context);
  assert.equal((await context.window.SmartsProBackend.submitBooking()).success, false);
  assert.equal((await context.window.SmartsProBackend.submitEstimateRequest(null)).success, false);
});

test('security policy denies injection, framing, third-party connections, and form posts while allowing same-origin API and media requests', async () => {
  const csp = headers['Content-Security-Policy'];
  for (const directive of ["default-src 'none'", "script-src 'self'", "script-src-attr 'none'", "style-src 'self'", "style-src-attr 'none'", "img-src 'self'", "font-src 'self'", "media-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'", "frame-src 'none'", 'upgrade-insecure-requests']) {
    assert.ok(csp.split('; ').includes(directive), directive);
  }
  assert.doesNotMatch(csp, /unsafe-|\*/);
  for (const directive of csp.split('; ')) {
    assert.doesNotMatch(directive, /https:/, directive);
  }
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'DENY');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.equal(headers['X-Permitted-Cross-Domain-Policies'], 'none');
  assert.equal(headers['Access-Control-Allow-Origin'], undefined);
  assert.match(headers['Strict-Transport-Security'], /^max-age=31536000$/);
  assert.match(headers['Permissions-Policy'], /autoplay=\(self\).*camera=\(\).*geolocation=\(\).*microphone=\(\).*payment=\(\)/);
  const fallback = csp.replace("; frame-ancestors 'none'; upgrade-insecure-requests", '');
  for (const file of ['index.html', '404.html']) {
    const html = await read(file);
    assert.equal(html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1], fallback);
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('</head>'));
  }
});

test('public HTML has no static personal-data forms when JS is off, no inline code, no external executable resources, valid alt text on all images, and complete legal/privacy disclosures', async () => {
  for (const file of ['index.html', '404.html']) {
    const html = await read(file);
    assert.doesNotMatch(html, /<form\b|<textarea\b|type="(?:text|email|tel|date|password|file)"/i);
    assert.doesNotMatch(html, /\s(?:on\w+|style)\s*=|javascript:|<base\b|<iframe\b/i);
    assert.doesNotMatch(html, /leads-modal|leads-table|link-open-leads|success-ref-code|book-name/);
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.equal(script[2].trim(), '');
      assert.match(script[1], /^ src="assets\/js\/[a-z-]+\.js"(?: defer)?$/);
    }
    for (const img of html.matchAll(/<img\b([^>]*)>/gi)) {
      const altMatch = img[1].match(/\balt="([^"]*)"/i);
      assert.ok(altMatch && altMatch[1].trim().length > 0, `Image missing descriptive alt text in ${file}: <img${img[1]}>`);
    }
    for (const asset of html.matchAll(/(?:src|data-src|poster|href)="\/?(assets\/[^"?#]+)"/g)) {
      assert.ok(publicFiles.includes(asset[1]), 'Unpublished asset: ' + asset[1]);
    }
    for (const video of html.matchAll(/<video\b([^>]*)>/gi)) {
      assert.match(video[1], /\bmuted\b/i, `Hero video must be muted in ${file}`);
      assert.match(video[1], /\bplaysinline\b/i, `Hero video must declare playsinline in ${file}`);
      assert.match(video[1], /\bposter="assets\/images\/[a-z0-9-]+\.jpg"/i, `Hero video must include a local poster fallback in ${file}`);
    }
    assert.doesNotMatch(html, /\bsrc="(?:https?:)?\/\//i);
    const allowedExternalUrls = new Set([
      'https://builtforbusiness.net/',
      'https://share.google/qxRaiWqPZy8jyHRL2'
    ]);
    for (const extHref of html.matchAll(/\bhref="((?:https?:)?\/\/[^"]+)"/gi)) {
      assert.ok(allowedExternalUrls.has(extHref[1]), `Unexpected external URL in ${file}: ${extHref[1]}`);
    }
  }
  const indexHtml = await read('index.html');
  assert.match(indexHtml, /Privacy Policy/i);
  assert.match(indexHtml, /Terms of Service/i);
  assert.match(indexHtml, /Refund Policy/i);
  assert.match(indexHtml, /10% fee/i);
  assert.match(indexHtml, /Cookie Policy/i);
  assert.match(indexHtml, /18 years of age or older/i);
  assert.match(indexHtml, /Data Deletion/i);
  assert.match(indexHtml, /smartsprosolutions@gmail\.com/);
  for (const gbpId of ['nav-gbp-widget', 'drawer-gbp-link', 'bottom-gbp-link', 'footer-gbp-link']) {
    const linkPattern = new RegExp(`<a[^>]*id="${gbpId}"[^>]*>|href="https:\\/\\/share\\.google\\/qxRaiWqPZy8jyHRL2"[^>]*id="${gbpId}"`, 'i');
    assert.match(indexHtml, linkPattern, `Missing Google Business Profile link #${gbpId}`);
  }
  assert.match(indexHtml, /href="https:\/\/share\.google\/qxRaiWqPZy8jyHRL2"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*id="nav-gbp-widget"/);
  assert.match(indexHtml, /id="google-profile"[^>]*aria-labelledby="gbp-section-title"/);
  assert.doesNotMatch(indexHtml, /gbp-map-panel|id="gbp-map-canvas"|id="gbp-map-fallback"|id="gbp-zone-readout"|data-map-city=|gbp-map-legend/);
});

test('browser scripts have no unsafe HTML sinks, credential signatures, or browser storage writes, and only api.js performs same-origin fetch calls', async () => {
  for (const file of publicFiles.filter(file => file.endsWith('.js'))) {
    const source = await read(file);
    new Script(source, { filename: file });
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function\s*\(/);
    assert.doesNotMatch(source, /XMLHttpRequest|sendBeacon|WebSocket|\.setItem\s*\(|indexedDB|document\.cookie|\bMath\.random\s*\(/);
    if (file !== 'assets/js/api.js') {
      assert.doesNotMatch(source, /\bfetch\s*\(/);
    }
    assert.doesNotMatch(source, /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|AKIA[A-Z0-9]{16}|ghp_[A-Za-z0-9]{30,}/);
  }
  for (const file of publicFiles.filter(file => file.endsWith('.css'))) {
    assert.doesNotMatch(await read(file), /https?:|url\(\s*['"]?(?:\/\/|data:)/i);
  }
});

test('deployments publish only the explicit public manifest and never expose source maps', async () => {
  assert.equal(deployment.outputDirectory, 'dist');
  assert.equal(deployment.buildCommand, 'npm run build');
  assert.match(deployment.installCommand, /--ignore-scripts/);
  assert.equal(new Set(publicFiles).size, publicFiles.length);
  assert.equal(publicFiles.some(f => f.endsWith('.map')), false);
  await build();
  async function walk(directory, prefix = '') {
    const paths = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      assert.equal(entry.isSymbolicLink(), false);
      const file = prefix + entry.name;
      if (entry.isDirectory()) paths.push(...await walk(resolve(directory, entry.name), file + '/'));
      else paths.push(file);
    }
    return paths;
  }
  const builtFiles = (await walk(output)).sort();
  assert.deepEqual(builtFiles, [...publicFiles, '_headers'].sort());
  assert.equal(builtFiles.some(f => f.endsWith('.map')), false);
  const hostHeaders = await readFile(resolve(output, '_headers'), 'utf8');
  for (const [key, value] of Object.entries(headers)) assert.ok(hostHeaders.includes(`${key}: ${value}`));
});

test('vendored fonts match recorded source hashes and include redistribution licenses', async () => {
  const sources = JSON.parse(await read('assets/fonts/provenance.json'));
  assert.equal(sources.length, 3);
  for (const source of sources) {
    const slug = source.family.toLowerCase().replaceAll(' ', '');
    const bytes = await readFile(resolve(root, `assets/fonts/${slug}-latin.woff2`));
    assert.equal(bytes.subarray(0, 4).toString(), 'wOF2');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), source.sha256);
    assert.match(await read(`assets/fonts/${slug}-OFL.txt`), /SIL OPEN FONT LICENSE/);
  }
});

test('preview serves hardened assets, rejects writes to static routes, and does not expose repository files', async () => {
  const server = createPreviewServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/', '/index.html', '/assets/js/api.js', '/assets/css/fonts.css']) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.ok(response.headers.get('content-security-policy').includes("connect-src 'self'"));
      await response.arrayBuffer();
    }
    for (const path of ['/.env', '/.env.example', '/.git/config', '/.vercel/project.json', '/package.json', '/README.md', '/security/public-files.json', '/scripts/build.mjs', '/server/intake-service.mjs', '/_headers', '/api/bookings', '/admin', '/assets/../.env', '/%2e%2e%2f.env']) {
      const response = await fetch(base + path);
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      await response.arrayBuffer();
    }
    const rejected = await fetch(base + '/', { method: 'POST', body: 'test' });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get('allow'), 'GET, HEAD');
    await rejected.arrayBuffer();
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('server intake API enforces SECURITY-ROADMAP Section 1 validation, price recalculation, calendar slot locking, idempotency, rate limits, and email+.ics generation', async () => {
  const sentEmails = [];
  const fixedNow = new Date('2026-11-04T15:00:00Z'); // Wednesday
  const intakeService = createIntakeService({
    nowFn: () => fixedNow,
    includeBaselineSchedule: false,
    rateLimitMax: 5,
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-double' };
    }
  });

  const server = createPreviewServer({ intakeService });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const validPayload = {
    customer: {
      firstName: 'José',
      lastName: 'García-López',
      phone: '(318) 555-0142',
      email: 'jose.garcia@example.com',
      notes: 'Please focus on kitchen counters and master bath. Friendly golden retriever in backyard.'
    },
    appointment: {
      preferredDate: '2026-11-06', // Friday
      preferredWindow: '08:00-11:00'
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 4,
      fullBaths: 2,
      halfBaths: 1,
      sqft: 1800,
      additionalInfo: {
        hasPets: 'yes',
        lastCleaned: '1-3 Months ago',
        occupancy: 'Occupied, we live there',
        condition: 'Average, normal use'
      },
      frequency: 'weekly',
      addons: {
        fridge: 1,
        fridgeDouble: 0,
        oven: 0,
        pets: 1
      }
    },
    companyWebsite: ''
  };

  try {
    // 1. Check GET /api/calendar-availability returns no-store, Mon-Fri 8:00 AM - 4:30 PM, and all of Nov 2026 + all of Dec 2026
    const availRes = await fetch(`${base}/api/calendar-availability`);
    assert.equal(availRes.status, 200);
    assert.equal(availRes.headers.get('cache-control'), 'no-store');
    const availData = await availRes.json();
    assert.equal(availData.businessHours, 'Mon – Fri · 8:00 AM – 4:30 PM');
    assert.equal(availData.maxAdvanceDate, '2026-12-31');
    assert.equal(availData.paymentPolicy, '50% Deposit Required In Person (No Online Payment) • Estimate Sent to Owner Email');
    assert.ok(Array.isArray(availData.availableDates));
    assert.ok(availData.availableDates.some(d => d.date === '2026-11-30'));
    assert.ok(availData.availableDates.some(d => d.date === '2026-12-31'));
    assert.ok(Array.isArray(availData.calendarMonths));
    assert.equal(availData.calendarMonths.length, 2);
    assert.equal(availData.calendarMonths[0].monthKey, '2026-11');
    assert.equal(availData.calendarMonths[1].monthKey, '2026-12');
    // Verify Thanksgiving (2026-11-26) and Day After Thanksgiving (2026-11-27) are automatically excluded from availableDates
    assert.equal(availData.availableDates.some(d => d.date === '2026-11-26' || d.date === '2026-11-27'), false);

    // 2. Reject unsupported HTTP methods and Content-Types
    const getOnPostRoute = await fetch(`${base}/api/estimate-request`);
    assert.equal(getOnPostRoute.status, 405);

    const wrongTypeRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(validPayload)
    });
    assert.equal(wrongTypeRes.status, 415);

    // 3. Reject cross-site Sec-Fetch-Site and foreign Origin headers
    const crossSiteRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site'
      },
      body: JSON.stringify(validPayload)
    });
    assert.equal(crossSiteRes.status, 403);

    // 4. Reject oversized payloads (> 16 KiB)
    const oversizedRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...validPayload, padding: 'A'.repeat(17000) })
    });
    assert.equal(oversizedRes.status, 413);

    // 5. Reject client-supplied price or privilege fields (tampering test)
    const tamperedPrice = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({ ...validPayload, grandTotal: 1 }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.10'
    });
    assert.equal(tamperedPrice.status, 400);
    assert.equal(tamperedPrice.body.code, 'CLIENT_PRICE_REJECTED');

    // 6. Reject credit-card numbers in notes and HTML/control-char injection without echoing input
    const cardInNotes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        customer: { ...validPayload.customer, notes: 'Charge my card 4532 0151 1283 0366 please' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.11'
    });
    assert.equal(cardInNotes.status, 400);
    assert.equal(cardInNotes.body.code, 'SENSITIVE_DATA_REJECTED');
    assert.doesNotMatch(JSON.stringify(cardInNotes.body), /4532/);

    const xssName = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        customer: { ...validPayload.customer, firstName: '<script>alert(1)</script>' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.12'
    });
    assert.equal(xssName.status, 400);
    assert.doesNotMatch(JSON.stringify(xssName.body), /<script>/);

    // 6b. Reject phishing links in notes, disposable/typo email domains, and fake US phone numbers
    const phishingInNotes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        customer: { ...validPayload.customer, notes: 'Click here https://evil-phishing-site.com/login to claim' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.12'
    });
    assert.equal(phishingInNotes.status, 400);
    assert.equal(phishingInNotes.body.code, 'PHISHING_LINK_REJECTED');

    const burnerEmail = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        customer: { ...validPayload.customer, email: 'spammer@mailinator.com' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.12'
    });
    assert.equal(burnerEmail.status, 400);
    assert.equal(burnerEmail.body.code, 'UNVERIFIED_EMAIL_DOMAIN');

    assert.equal(validateUsPhoneNanp('3185644360').valid, true);
    assert.equal(validateUsPhoneNanp('3185644360').formatted, '(318) 564-4360');
    assert.equal(validateUsPhoneNanp('5555555555').valid, false);
    assert.equal(validateUsPhoneNanp('3181111111').valid, false);
    assert.equal(validateUsPhoneNanp('1234567890').valid, false);
    assert.equal(
      await verifyEmailDomainHasMx('user@realdomain.org', async () => [{ exchange: 'mx1.realdomain.org', priority: 10 }]),
      true
    );
    assert.equal(
      await verifyEmailDomainHasMx('user@nullmx.org', async () => [{ exchange: '.', priority: 0 }]),
      false
    );
    assert.equal(
      await verifyEmailDomainHasMx('user@nonexistent.invalid', async () => {
        throw new Error('ENOTFOUND');
      }),
      false
    );

    // 7. Reject past dates, dates beyond the next calendar month (e.g. Jan 2027 while in Nov 2026), weekends, holidays, and non-leap-year Feb 29
    const pastDateRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2026-11-01', preferredWindow: '08:00-11:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.13'
    });
    assert.equal(pastDateRes.status, 400);
    assert.equal(pastDateRes.body.code, 'DATE_OUT_OF_RANGE');

    const overNextMonthRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2027-01-04', preferredWindow: '08:00-11:00' } // Beyond Dec 2026 while in Nov 2026
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.13'
    });
    assert.equal(overNextMonthRes.status, 400);
    assert.equal(overNextMonthRes.body.code, 'DATE_OUT_OF_RANGE');

    // Verify that when it turns Dec 1, 2026, the customer can select any open date in all of December 2026 and January 2027
    const decFirstService = createIntakeService({
      nowFn: () => new Date('2026-12-01T15:00:00Z'),
      includeBaselineSchedule: false,
      mailTransport: async () => ({ delivered: true, provider: 'test-double' })
    });
    const decFirstAvail = decFirstService.getCalendarAvailability();
    assert.equal(decFirstAvail.maxAdvanceDate, '2027-01-31');
    assert.equal(decFirstAvail.calendarMonths[0].monthKey, '2026-12');
    assert.equal(decFirstAvail.calendarMonths[1].monthKey, '2027-01');
    assert.ok(decFirstAvail.availableDates.some(d => d.date === '2027-01-29'));

    const saturdayRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2026-11-07', preferredWindow: '08:00-11:00' } // Saturday
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.13'
    });
    assert.equal(saturdayRes.status, 400);
    assert.equal(saturdayRes.body.code, 'WEEKEND_CLOSED');

    const sundayRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2026-11-08', preferredWindow: '08:00-11:00' } // Sunday
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.13'
    });
    assert.equal(sundayRes.status, 400);
    assert.equal(sundayRes.body.code, 'WEEKEND_CLOSED');

    const holidayRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2026-11-26', preferredWindow: '08:00-11:00' } // Thanksgiving Day
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.14'
    });
    assert.equal(holidayRes.status, 400);
    assert.equal(holidayRes.body.code, 'HOLIDAY_CLOSED');

    const nonLeapFeb29 = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2027-02-29', preferredWindow: '08:00-11:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.14'
    });
    assert.equal(nonLeapFeb29.status, 400);
    assert.equal(nonLeapFeb29.body.code, 'INVALID_CALENDAR_DATE');

    // Verify leap-year Feb 29 (Tuesday 2028-02-29) is accepted when clock is in Feb 2028
    const leapYearService = createIntakeService({
      nowFn: () => new Date('2028-02-20T15:00:00Z'),
      includeBaselineSchedule: false,
      mailTransport: async () => ({ delivered: true, provider: 'test-double' })
    });
    const leapYearRes = await leapYearService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2028-02-29', preferredWindow: '08:00-11:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.15'
    });
    assert.equal(leapYearRes.status, 200);
    assert.equal(leapYearRes.body.appointment.preferredDate, '2028-02-29');

    // 7b. Verify removed Specific Areas & Organizing fields fail closed, and 2000 sqft Standard ($325) and Deep ($429) one-time quotes hold
    const removedSpecificMode = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        quote: { ...validPayload.quote, scopeMode: 'specific' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.15'
    });
    assert.equal(removedSpecificMode.status, 400);
    assert.equal(removedSpecificMode.body.code, 'INVALID_SCOPE_MODE');

    const removedSpecificFields = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        quote: { ...validPayload.quote, specificAreasText: 'Patio', specificHours: 2 }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.15'
    });
    assert.equal(removedSpecificFields.status, 400);
    assert.equal(removedSpecificFields.body.code, 'INVALID_QUOTE_FIELDS');

    const removedOrganizingAddon = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        quote: { ...validPayload.quote, addons: { ...validPayload.quote.addons, organizing: 1 } }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.15'
    });
    assert.equal(removedOrganizingAddon.status, 400);
    assert.equal(removedOrganizingAddon.body.code, 'INVALID_ADDONS');

    const standard2000Quote = calculateAuthoritativeQuote({
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 2000,
      additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
      frequency: 'onetime',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
    });
    assert.equal(standard2000Quote.basePrice, 250);
    assert.equal(standard2000Quote.frequencySurcharge, 75);
    assert.equal(standard2000Quote.totalEstimatedHours, 5);
    assert.equal(standard2000Quote.grandTotal, 325);

    const deep2000Quote = calculateAuthoritativeQuote({
      serviceCategory: 'residential',
      serviceType: 'deep',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 2000,
      additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
      frequency: 'onetime',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
    });
    assert.equal(deep2000Quote.basePrice, 330);
    assert.equal(deep2000Quote.frequencySurcharge, 99);
    assert.equal(deep2000Quote.totalEstimatedHours, 5.5);
    assert.equal(deep2000Quote.grandTotal, 429);

    // 8. Valid weekly anchor request recalculates authoritative total ($275 base + $0 weekly surcharge + $54.99 fridge + $49 sq-ft-scaled pets at 1,800 sq ft = $378.99),
    // sends automated email + .ics invite to smartsprosolutions@gmail.com, and locks the calendar slot!
    const idemKey = 'sps-test-idempotency-key-0001';
    const validRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idemKey
      },
      body: JSON.stringify(validPayload)
    });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.headers.get('cache-control'), 'no-store');
    assert.equal(validRes.headers.get('access-control-allow-origin'), null);
    const validData = await validRes.json();
    assert.equal(validData.success, true);
    assert.match(validData.referenceCode, /^SPS-[0-9A-F]{10}$/);
    assert.equal(validData.verifiedEstimate.grandTotal, 378.99);
    assert.equal(validData.verifiedEstimate.basePrice, 275);
    assert.equal(validData.verifiedEstimate.frequencySurcharge, 0);
    assert.equal(validData.verifiedEstimate.addonsTotal, 103.99);
    assert.equal(validData.verifiedEstimate.pricingModel, 'WEEKLY_ANCHOR_HYBRID_PRICING');
    assert.match(validData.message, /50% deposit is required in person/i);
    assert.doesNotMatch(validData.message, /\bHours?\b/i);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].emailPackage.to, 'smartsprosolutions@gmail.com');
    assert.equal(sentEmails[0].emailPackage.replyTo, 'jose.garcia@example.com');
    assert.match(sentEmails[0].emailPackage.textBody, /José García-López/);
    assert.match(sentEmails[0].emailPackage.textBody, /\(318\) 555-0142/);
    assert.match(sentEmails[0].emailPackage.textBody, /Friendly golden retriever in backyard/);
    assert.match(sentEmails[0].emailPackage.textBody, /Privacy, Opt-Out & Data Deletion/i);
    assert.match(sentEmails[0].emailPackage.htmlBody, /Privacy, Opt-Out &amp; Data Deletion/i);
    assert.match(sentEmails[0].emailPackage.textBody, /flexible workload windows/i);
    assert.match(sentEmails[0].emailPackage.icsContent, /BEGIN:VCALENDAR/);
    assert.match(sentEmails[0].emailPackage.icsContent, /DTSTART;TZID=America\/Chicago:20261106T080000/);
    assert.match(sentEmails[0].emailPackage.icsContent, /DTEND;TZID=America\/Chicago:20261106T110000/);
    assert.match(sentEmails[0].emailPackage.icsContent, /RRULE:FREQ=WEEKLY/);
    assert.match(sentEmails[0].emailPackage.icsContent, /50% deposit required in person/i);
    assert.doesNotMatch(sentEmails[0].emailPackage.icsContent, /Est\. Cleaning Time:/);
    assert.match(sentEmails[0].emailPackage.finishEarlyUrl, /\/api\/finish-early\?token=/);
    assert.doesNotMatch(sentEmails[0].emailPackage.textBody, /Est\. Cleaning Time:/);
    assert.doesNotMatch(sentEmails[0].emailPackage.htmlBody, /Est\. Cleaning Time:/);
    assert.match(sentEmails[0].emailPackage.htmlBody, /Finish Early/);
    assert.ok(sentEmails[0].emailPackage.customerConfirmation);
    assert.equal(sentEmails[0].emailPackage.customerConfirmation.to, 'jose.garcia@example.com');
    assert.match(sentEmails[0].emailPackage.customerConfirmation.htmlBody, /\$378\.99/);
    assert.match(sentEmails[0].emailPackage.customerConfirmation.htmlBody, /50% deposit is required in person/i);
    assert.match(sentEmails[0].emailPackage.customerConfirmation.htmlBody, /flexible workload windows/i);
    assert.doesNotMatch(sentEmails[0].emailPackage.customerConfirmation.textBody, /Est\. Cleaning Time:/i);
    assert.doesNotMatch(sentEmails[0].emailPackage.customerConfirmation.htmlBody, /Est\. Cleaning Time:/i);
    assert.doesNotMatch(sentEmails[0].emailPackage.customerConfirmation.textBody, /finish-early/i);
    assert.doesNotMatch(sentEmails[0].emailPackage.customerConfirmation.htmlBody, /Finish Early/i);

    // 8b. SSRF webhook URL guard blocks non-HTTPS, localhost, cloud metadata (169.254.169.254), and private IP literals
    assert.equal(isSafeWebhookUrl('https://script.google.com/macros/s/example/exec'), true);
    assert.equal(isSafeWebhookUrl('http://script.google.com/macros/s/example/exec'), false);
    assert.equal(isSafeWebhookUrl('https://localhost/webhook'), false);
    assert.equal(isSafeWebhookUrl('https://127.0.0.1/webhook'), false);
    assert.equal(isSafeWebhookUrl('https://169.254.169.254/latest/meta-data/'), false);
    assert.equal(isSafeWebhookUrl('https://10.0.0.1/webhook'), false);
    assert.equal(isSafeWebhookUrl('https://192.168.1.1/webhook'), false);
    assert.equal(isSafeWebhookUrl('https://[::1]/webhook'), false);

    // 9. Idempotent retry with same key and payload returns cached 200 without sending duplicate email
    const replayRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idemKey
      },
      body: JSON.stringify(validPayload)
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.headers.get('x-idempotent-replay'), 'true');
    const replayData = await replayRes.json();
    assert.equal(replayData.referenceCode, validData.referenceCode);
    assert.equal(sentEmails.length, 1);

    // 10. Reusing same Idempotency-Key with a different payload returns 409 Conflict
    const conflictIdemRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idemKey
      },
      body: JSON.stringify({
        ...validPayload,
        appointment: { preferredDate: '2026-11-06', preferredWindow: '11:00-14:00' }
      })
    });
    assert.equal(conflictIdemRes.status, 409);

    // 11. Second booking for the same date+window from another customer is rejected (409 SLOT_ALREADY_BOOKED)
    const doubleBookRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        customer: {
          firstName: 'Marie',
          lastName: 'Curie',
          phone: '(318) 555-0199',
          email: 'marie@example.com',
          notes: ''
        }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.50'
    });
    assert.equal(doubleBookRes.status, 409);
    assert.equal(doubleBookRes.body.code, 'SLOT_ALREADY_BOOKED');

    // 11a. Submitting the same customer email WITHOUT a signed updateToken cannot overwrite the slot (prevents email-guessing slot hijacking)
    const unverifiedSameEmailOverwriteRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        quote: {
          ...validPayload.quote,
          addons: { ...validPayload.quote.addons, oven: 1 }
        }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.51'
    });
    assert.equal(unverifiedSameEmailOverwriteRes.status, 409);
    assert.equal(unverifiedSameEmailOverwriteRes.body.code, 'SLOT_ALREADY_BOOKED');

    // 11b. Same customer with their signed updateToken can edit their confirmed request to add Inside Oven (+$61.88) & Power Wash Window Sets (+$50.00) on top of base Standard Clean ($275) + Fridge ($54.99) + Pets ($49 at 1,800 sq ft) = $490.87
    const editedSameCustomerRes = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...validPayload,
        quote: {
          ...validPayload.quote,
          addons: { ...validPayload.quote.addons, oven: 1, powerWashWindows: 2 }
        },
        updateToken: validData.updateToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.51'
    });
    assert.equal(editedSameCustomerRes.status, 200);
    assert.equal(editedSameCustomerRes.body.success, true);
    assert.equal(editedSameCustomerRes.body.verifiedEstimate.basePrice, 275);
    assert.equal(editedSameCustomerRes.body.verifiedEstimate.addonsTotal, 215.87);
    assert.equal(editedSameCustomerRes.body.verifiedEstimate.grandTotal, 490.87);
    const sameCustEditEmail = sentEmails[sentEmails.length - 1].emailPackage;
    assert.match(sameCustEditEmail.htmlBody, /Residential Standard Clean/);
    assert.match(sameCustEditEmail.htmlBody, /4 Bed, 2 Full Bath, 1 Half Bath/);
    assert.match(sameCustEditEmail.htmlBody, /Inside Oven Cleaning/);
    assert.match(sameCustEditEmail.htmlBody, /Power Wash Window Sets/);

    // 12. Verify GET /api/calendar-availability now shows the initial date AND recurring weekly dates as BOOKED with zero customer PII
    const availAfter = await (await fetch(`${base}/api/calendar-availability`)).json();
    const bookedEntry = availAfter.upcomingBookings.find(
      b => b.date === '2026-11-06' && b.slotId === '08:00-11:00'
    );
    assert.ok(bookedEntry);
    assert.equal(bookedEntry.status, 'BOOKED');
    const nextWeekRecurring = availAfter.availableDates.find(d => d.date === '2026-11-13');
    assert.ok(nextWeekRecurring);
    assert.equal(nextWeekRecurring.slots.find(s => s.slotId === '08:00-11:00').status, 'BOOKED');
    assert.doesNotMatch(JSON.stringify(availAfter), /José|García|jose\.garcia|555-0142/);

    // 13. Rate limit check: exceeding 5 requests per window from same IP returns 429 + Retry-After
    for (let i = 0; i < 5; i++) {
      await intakeService.processEstimateRequest({
        rawBody: 'malformed',
        headers: { 'content-type': 'application/json' },
        clientIp: '10.0.0.99'
      });
    }
    const rateLimited = await intakeService.processEstimateRequest({
      rawBody: JSON.stringify(validPayload),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.99'
    });
    assert.equal(rateLimited.status, 429);
    assert.ok(Number(rateLimited.headers['Retry-After']) > 0);

    // 14. Fail-closed check when no mail provider is configured
    const unconfiguredService = createIntakeService({
      nowFn: () => fixedNow,
      includeBaselineSchedule: false
    });
    const unconfRes = await unconfiguredService.processEstimateRequest({
      rawBody: JSON.stringify(validPayload),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.77'
    });
    assert.equal(unconfRes.status, 503);
    assert.equal(unconfRes.body.success, false);
    assert.equal(unconfRes.body.code, 'EMAIL_PROVIDER_UNCONFIGURED');
    assert.match(unconfRes.body.fallbackMailtoUrl, /^mailto:smartsprosolutions%40gmail\.com/);
    const decodedUnconfMailto = decodeURIComponent(unconfRes.body.fallbackMailtoUrl);
    assert.doesNotMatch(decodedUnconfMailto, /finish-early|EARLY COMPLETION CONTROL/i);
    assert.doesNotMatch(unconfRes.body.icsContent || '', /finish-early/i);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('fixed calendar time blocks, recurring monthly/weekly blocking, updateToken [UPDATED] replacement, and /api/finish-early work end-to-end', async () => {
  let activeNow = new Date('2026-11-09T14:00:00Z'); // Monday 8:00 AM CST (Nov 9, 2026)
  const sentEmails = [];
  const calendarActions = [];

  const service = createIntakeService({
    nowFn: () => activeNow,
    includeBaselineSchedule: false,
    rateLimitMax: 20,
    finishEarlySecret: 'test-finish-early-secret-32-chars-minimum',
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({
        emailPackage,
        record,
        referenceCode,
        previousReferenceCode: record.previousReferenceCode || ''
      });
      return { delivered: true, provider: 'test-double' };
    },
    calendarActionTransport: async (payload) => {
      calendarActions.push(payload);
      return { delivered: true, provider: 'test-double' };
    }
  });

  const server = createPreviewServer({ intakeService: service });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const makePayload = (overrides = {}) => ({
    customer: {
      firstName: 'Ada',
      lastName: 'Lovelace',
      phone: '(318) 555-0188',
      email: 'ada@example.com',
      notes: '',
      ...(overrides.customer || {})
    },
    appointment: {
      preferredDate: '2026-11-10', // Tuesday
      preferredWindow: '08:00-11:00',
      ...(overrides.appointment || {})
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'deep',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 2000,
      additionalInfo: {
        hasPets: 'no',
        lastCleaned: '1-3 Months ago',
        occupancy: 'Occupied, we live there',
        condition: 'Average, normal use'
      },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 },
      ...(overrides.quote || {})
    },
    companyWebsite: ''
  });

  try {
    // 1. All arrival windows remain selectable regardless of estimated hours (unless already booked)
    const lateAfternoonDeepRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makePayload({
          customer: { email: 'latewin@example.com', firstName: 'Late', lastName: 'Window', phone: '(318) 555-0166' },
          appointment: { preferredDate: '2026-11-11', preferredWindow: '14:00-16:30' }
        })
      )
    });
    assert.equal(lateAfternoonDeepRes.status, 200);
    const lateAfternoonData = await lateAfternoonDeepRes.json();
    assert.equal(lateAfternoonData.appointment.preferredWindow, '14:00-16:30');
    assert.ok(lateAfternoonData.updateToken);

    const middayDeepFridgeRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makePayload({
          customer: { email: 'middaywin@example.com', firstName: 'Mid', lastName: 'Window', phone: '(318) 555-0167' },
          appointment: { preferredDate: '2026-11-13', preferredWindow: '11:00-14:00' },
          quote: { addons: { fridge: 1, fridgeDouble: 0, oven: 0, pets: 0 } }
        })
      )
    });
    assert.equal(middayDeepFridgeRes.status, 200);

    // 2. Book 5.5-hour Deep Clean at 08:00-11:00 (fixed time block stays 8:00 AM - 11:00 AM)
    const emailIdxBeforeMorning = sentEmails.length;
    const morningDeepRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makePayload())
    });
    assert.equal(morningDeepRes.status, 200);
    const morningDeepData = await morningDeepRes.json();
    assert.equal(morningDeepData.verifiedEstimate.totalEstimatedHours, 5.5);
    assert.equal(morningDeepData.appointment.scheduledEndLabel, '11:00 AM');
    assert.match(sentEmails[emailIdxBeforeMorning].emailPackage.icsContent, /DTEND;TZID=America\/Chicago:20261110T110000/);

    // 2b. Edit that booking using updateToken to add a fridge (+0.5h -> 6.0 hrs, $384.99) keeping SAME Reference ID
    const morningEditRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({ quote: { addons: { fridge: 1, fridgeDouble: 0, oven: 0, pets: 0 } } }),
        updateToken: morningDeepData.updateToken
      })
    });
    assert.equal(morningEditRes.status, 200);
    const morningEditData = await morningEditRes.json();
    assert.equal(morningEditData.isUpdated, true);
    assert.equal(morningEditData.updateCount, 1);
    assert.equal(morningEditData.referenceCode, morningDeepData.referenceCode);
    assert.equal(morningEditData.verifiedEstimate.grandTotal, 384.99);
    assert.equal(morningEditData.verifiedEstimate.totalEstimatedHours, 6);
    assert.equal(morningEditData.appointment.scheduledEndLabel, '11:00 AM');
    const morningEmail = sentEmails[sentEmails.length - 1];
    assert.equal(morningEmail.previousReferenceCode, morningDeepData.referenceCode);
    assert.match(morningEmail.emailPackage.subject, /^\[UPDATED\] /);
    assert.match(morningEmail.emailPackage.htmlBody, /#16A34A/);
    assert.match(morningEmail.emailPackage.htmlBody, /#1D4ED8/);
    assert.match(morningEmail.emailPackage.htmlBody, /What Was Added \/ Updated/);
    assert.match(morningEmail.emailPackage.htmlBody, /\+ ADDED/);
    assert.match(morningEmail.emailPackage.htmlBody, /Single Fridge Cleaning/);
    assert.match(morningEmail.emailPackage.htmlBody, /\+1 added \(0x → 1x, \+\$54\.99\)/);
    assert.match(morningEmail.emailPackage.icsContent, /UID:/);
    assert.match(morningEmail.emailPackage.icsContent, /SEQUENCE:1/);
    assert.match(morningEmail.emailPackage.icsContent, /SUMMARY:\\\[UPDATED\\\] |SUMMARY:\[UPDATED\] /);
    assert.match(morningEmail.emailPackage.customerConfirmation.subject, /^\[UPDATED APPOINTMENT\] /);
    assert.match(morningEmail.emailPackage.customerConfirmation.htmlBody, /\$330\.00/);
    assert.match(morningEmail.emailPackage.customerConfirmation.htmlBody, /\$384\.99/);
    assert.doesNotMatch(morningEmail.emailPackage.customerConfirmation.htmlBody, /Finish Early/i);

    // 2c. Edit #2 on top of Edit #1 (adding an Inside Oven +$61.88 -> $446.87) STILL keeps exact same Reference ID & succeeds!
    const morningEdit2Res = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({ quote: { addons: { fridge: 1, fridgeDouble: 0, oven: 1, pets: 0 } } }),
        updateToken: morningEditData.updateToken
      })
    });
    assert.equal(morningEdit2Res.status, 200);
    const morningEdit2Data = await morningEdit2Res.json();
    assert.equal(morningEdit2Data.referenceCode, morningDeepData.referenceCode);
    assert.equal(morningEdit2Data.updateCount, 2);
    assert.equal(morningEdit2Data.verifiedEstimate.grandTotal, 446.87);
    assert.match(sentEmails[sentEmails.length - 1].emailPackage.subject, /^\[UPDATED #2\] /);
    assert.match(sentEmails[sentEmails.length - 1].emailPackage.htmlBody, /Inside Oven Cleaning/);
    assert.match(sentEmails[sentEmails.length - 1].emailPackage.htmlBody, /\+1 added \(0x → 1x, \+\$61\.88\)/);
    assert.match(sentEmails[sentEmails.length - 1].emailPackage.icsContent, /SEQUENCE:2/);
    assert.match(sentEmails[sentEmails.length - 1].emailPackage.customerConfirmation.htmlBody, /\$384\.99/);
    assert.match(sentEmails[sentEmails.length - 1].emailPackage.customerConfirmation.htmlBody, /\$446\.87/);

    // 2d. Locked date & window check: editing updateToken with a different date or time block is rejected (400 APPOINTMENT_TIME_LOCKED)
    const timeChangeAttempt = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({
          appointment: { preferredDate: '2026-11-12', preferredWindow: '11:00-14:00' }
        }),
        updateToken: morningEdit2Data.updateToken
      })
    });
    assert.equal(timeChangeAttempt.status, 400);
    assert.equal((await timeChangeAttempt.json()).code, 'APPOINTMENT_TIME_LOCKED');

    // 2e. Token Crossover Blocked: passing a customer updateToken (kind: 'update') to /api/finish-early is rejected
    const crossoverGetRes = await fetch(
      `${base}/api/finish-early?token=${encodeURIComponent(morningEdit2Data.updateToken)}`
    );
    assert.equal(crossoverGetRes.status, 400);
    const crossoverPostRes = await fetch(`${base}/api/finish-early`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: morningEdit2Data.updateToken, mode: 'release_all' })
    });
    assert.equal(crossoverPostRes.status, 400);

    // 2f. No-Downgrade Floor Enforced: customer cannot downgrade service tier, reduce home size, or remove confirmed add-ons
    const downgradeServiceAttempt = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({
          quote: {
            serviceType: 'standard',
            addons: { fridge: 1, fridgeDouble: 0, oven: 1, pets: 0 }
          }
        }),
        updateToken: morningEdit2Data.updateToken
      })
    });
    assert.equal(downgradeServiceAttempt.status, 400);
    assert.equal((await downgradeServiceAttempt.json()).code, 'DOWNGRADE_NOT_PERMITTED');

    const removeAddonAttempt = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({
          quote: {
            addons: { fridge: 1, fridgeDouble: 0, oven: 0, pets: 0 } // trying to remove confirmed oven
          }
        }),
        updateToken: morningEdit2Data.updateToken
      })
    });
    assert.equal(removeAddonAttempt.status, 400);
    assert.equal((await removeAddonAttempt.json()).code, 'DOWNGRADE_NOT_PERMITTED');

    // 2g. Customer Identity Lock Enforced: customer cannot swap email, phone, or name on an existing booking
    const swapEmailAttempt = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({
          customer: { email: 'victim@example.com' },
          quote: { addons: { fridge: 1, fridgeDouble: 0, oven: 1, pets: 0 } }
        }),
        updateToken: morningEdit2Data.updateToken
      })
    });
    assert.equal(swapEmailAttempt.status, 403);
    assert.equal((await swapEmailAttempt.json()).code, 'CUSTOMER_IDENTITY_LOCKED');

    // 2h. 24-Hour Edit Cutoff Enforced: within 24 hours of appointment start, online edits lock (400 EDIT_WINDOW_CLOSED_24H)
    activeNow = new Date('2026-11-09T15:00:00Z'); // 9:00 AM CST Monday (23 hours before Tuesday 8:00 AM CST)
    const lateEditAttempt = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload({
          quote: { addons: { fridge: 1, fridgeDouble: 1, oven: 1, pets: 0 } }
        }),
        updateToken: morningEdit2Data.updateToken
      })
    });
    assert.equal(lateEditAttempt.status, 400);
    assert.equal((await lateEditAttempt.json()).code, 'EDIT_WINDOW_CLOSED_24H');
    activeNow = new Date('2026-11-09T14:00:00Z'); // restore clock for remaining tests

    // Tampered updateToken must fail closed with 400 INVALID_UPDATE_TOKEN
    const badUpdateRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makePayload(),
        updateToken: `${morningEdit2Data.updateToken}tamper`
      })
    });
    assert.equal(badUpdateRes.status, 400);
    assert.equal((await badUpdateRes.json()).code, 'INVALID_UPDATE_TOKEN');

    // 3. Another customer cannot book the SAME 08:00-11:00 slot on 2026-11-10 (409 SLOT_ALREADY_BOOKED),
    //    but CAN book 11:00-14:00 or 14:00-16:30 because calendar blocks remain discrete!
    const sameWindowConflictRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makePayload({
          customer: { email: 'bob@example.com', firstName: 'Bob', lastName: 'Smith', phone: '(318) 555-0123' },
          appointment: { preferredDate: '2026-11-10', preferredWindow: '08:00-11:00' },
          quote: { serviceType: 'standard' }
        })
      )
    });
    assert.equal(sameWindowConflictRes.status, 409);
    assert.equal((await sameWindowConflictRes.json()).code, 'SLOT_ALREADY_BOOKED');

    const afternoonBookingRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makePayload({
          customer: { email: 'carol@example.com', firstName: 'Carol', lastName: 'Jones', phone: '(318) 555-0144' },
          appointment: { preferredDate: '2026-11-10', preferredWindow: '14:00-16:30' },
          quote: { serviceType: 'standard' }
        })
      )
    });
    assert.equal(afternoonBookingRes.status, 200);
    const afternoonData = await afternoonBookingRes.json();
    assert.equal(afternoonData.appointment.scheduledEndLabel, '4:30 PM');

    // 3b. Monthly recurring clean on 2026-11-18 emits RRULE:FREQ=MONTHLY and blocks 2026-12-18
    const monthlyEmailIdx = sentEmails.length;
    const monthlyRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makePayload({
          customer: { email: 'monthly@example.com', firstName: 'Mona', lastName: 'Ray', phone: '(318) 555-0133' },
          appointment: { preferredDate: '2026-11-18', preferredWindow: '11:00-14:00' },
          quote: { frequency: 'monthly' }
        })
      )
    });
    assert.equal(monthlyRes.status, 200);
    assert.match(sentEmails[monthlyEmailIdx].emailPackage.icsContent, /RRULE:FREQ=MONTHLY/);
    const availMonthlyCheck = await (await fetch(`${base}/api/calendar-availability`)).json();
    const dec18 = availMonthlyCheck.availableDates.find(d => d.date === '2026-12-18');
    assert.ok(dec18);
    assert.equal(dec18.slots.find(s => s.slotId === '11:00-14:00').status, 'BOOKED');

    // 4. Two-step Finish Early verification on updated morning Deep Clean
    const finishEarlyUrl = new URL(morningEmail.emailPackage.finishEarlyUrl);
    const token = finishEarlyUrl.searchParams.get('token');
    assert.ok(token);

    // 4a. GET /api/finish-early?token=... renders safe HTML confirmation page without any mutation
    const getPageRes = await fetch(`${base}/api/finish-early?token=${encodeURIComponent(token)}`);
    assert.equal(getPageRes.status, 200);
    assert.ok(getPageRes.headers.get('content-security-policy').includes("form-action 'none'"));
    const pageHtml = await getPageRes.text();
    assert.doesNotMatch(pageHtml, /<form\b/i);
    assert.match(pageHtml, /btn-finish-now/);
    assert.equal(calendarActions.length, 0);

    // 4b. Tampered token is rejected cleanly on POST
    const badTokenPost = await fetch(`${base}/api/finish-early`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: `${token}tamper`, mode: 'now' })
    });
    assert.equal(badTokenPost.status, 400);

    // 4c. Advance clock to 9:20 AM CST on Tuesday 2026-11-10 (15:20Z) and confirm Finished Early Now
    //     9:20 AM + 30-min owner heads-up buffer = 9:50 AM -> snaps cleanly to 10:00 AM (600)
    activeNow = new Date('2026-11-10T15:20:00Z');
    const finishNowRes = await fetch(`${base}/api/finish-early`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, mode: 'now' })
    });
    assert.equal(finishNowRes.status, 200);
    const finishNowData = await finishNowRes.json();
    assert.equal(finishNowData.success, true);
    assert.equal(finishNowData.actualFinishLabel, '9:20 AM');
    assert.equal(finishNowData.bufferMinutes, 30);
    assert.equal(finishNowData.nextBookableStartLabel, '10:00 AM');
    assert.equal(finishNowData.earlyEndLabel, '10:00 AM');
    assert.ok(finishNowData.openWindowsNow.includes('10:00 AM – 1:00 PM'));
    assert.ok(finishNowData.openWindowsNow.includes('11:00 AM – 2:00 PM'));
    assert.equal(calendarActions.length, 1);
    assert.equal(calendarActions[0].action, 'finishEarly');
    assert.equal(calendarActions[0].releaseAll, false);

    // 4d. busyIntervals now reflects 2026-11-10 morning block shortened to 600 (10:00 AM incl. 30-min buffer), leaving 10:00 AM & 11:00 AM free!
    const availAfterEarly = await (await fetch(`${base}/api/calendar-availability`)).json();
    const shortenedMorning = availAfterEarly.busyIntervals.find(
      b => b.date === '2026-11-10' && b.startMinutes === 480
    );
    assert.ok(shortenedMorning);
    assert.equal(shortenedMorning.endMinutes, 600);

    // 4e. Also verify release_all on a future weekday (Thursday 2026-11-12) restores 08:00-11:00 to AVAILABLE in availableDates
    const thursdayRes = await fetch(`${base}/api/estimate-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makePayload({
          customer: { email: 'dana@example.com', firstName: 'Dana', lastName: 'Lee', phone: '(318) 555-0155' },
          appointment: { preferredDate: '2026-11-12', preferredWindow: '08:00-11:00' }
        })
      )
    });
    assert.equal(thursdayRes.status, 200);
    const thursdayAvailBefore = await (await fetch(`${base}/api/calendar-availability`)).json();
    const thuBefore = thursdayAvailBefore.availableDates.find(d => d.date === '2026-11-12');
    assert.equal(thuBefore.slots.find(s => s.slotId === '08:00-11:00').status, 'BOOKED');
    assert.equal(thuBefore.slots.find(s => s.slotId === '11:00-14:00').status, 'AVAILABLE');

    const thuToken = new URL(sentEmails[sentEmails.length - 1].emailPackage.finishEarlyUrl).searchParams.get('token');
    const releaseAllRes = await fetch(`${base}/api/finish-early`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: thuToken, mode: 'release_all' })
    });
    assert.equal(releaseAllRes.status, 200);
    const releaseAllJson = await releaseAllRes.json();
    assert.equal(releaseAllJson.releaseAll, true);
    assert.equal(releaseAllJson.openWindowsNow.length, 3);

    const thursdayAvailAfter = await (await fetch(`${base}/api/calendar-availability`)).json();
    const thuAfter = thursdayAvailAfter.availableDates.find(d => d.date === '2026-11-12');
    assert.equal(thuAfter.slots.find(s => s.slotId === '08:00-11:00').status, 'AVAILABLE');
    assert.equal(thuAfter.slots.find(s => s.slotId === '11:00-14:00').status, 'AVAILABLE');

    // 5. Verified edits bypass the strict unverified rate limit (allowing unlimited adjustments),
    //    while unverified requests still block past rateLimitMax.
    const strictLimitService = createIntakeService({
      nowFn: () => new Date('2026-11-09T14:00:00Z'),
      includeBaselineSchedule: false,
      rateLimitMax: 2,
      finishEarlySecret: 'strict-limit-test-secret-32-chars-minimum',
      mailTransport: async () => ({ delivered: true, provider: 'test-double' })
    });

    const initialBook = await strictLimitService.processEstimateRequest({
      rawBody: JSON.stringify(
        makePayload({
          customer: { email: 'repeat.editor@example.com', firstName: 'Repeat', lastName: 'Editor', phone: '(318) 555-0171' },
          appointment: { preferredDate: '2026-11-17', preferredWindow: '08:00-11:00' }
        })
      ),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.210'
    });
    assert.equal(initialBook.status, 200);
    let activeToken = initialBook.body.updateToken;

    for (let editIdx = 1; editIdx <= 4; editIdx++) {
      const editResp = await strictLimitService.processEstimateRequest({
        rawBody: JSON.stringify({
          ...makePayload({
            customer: { email: 'repeat.editor@example.com', firstName: 'Repeat', lastName: 'Editor', phone: '(318) 555-0171' },
            appointment: { preferredDate: '2026-11-17', preferredWindow: '08:00-11:00' },
            quote: { addons: { fridge: editIdx, fridgeDouble: 0, oven: 0, pets: 0 } }
          }),
          updateToken: activeToken
        }),
        headers: { 'content-type': 'application/json' },
        clientIp: '10.0.0.210'
      });
      assert.equal(editResp.status, 200);
      assert.equal(editResp.body.updateCount, editIdx);
      assert.equal(editResp.body.referenceCode, initialBook.body.referenceCode);
      activeToken = editResp.body.updateToken;
    }

    // Two unverified new attempts from the same IP hit 429 on the 2nd (1 initial + 1 more = 2, 3rd returns 429)
    const secondUnverified = await strictLimitService.processEstimateRequest({
      rawBody: JSON.stringify(
        makePayload({
          customer: { email: 'spam2@example.com', firstName: 'Spam', lastName: 'Two', phone: '(318) 555-0172' },
          appointment: { preferredDate: '2026-11-19', preferredWindow: '11:00-14:00' }
        })
      ),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.210'
    });
    assert.equal(secondUnverified.status, 200);

    const thirdUnverified = await strictLimitService.processEstimateRequest({
      rawBody: JSON.stringify(
        makePayload({
          customer: { email: 'spam3@example.com', firstName: 'Spam', lastName: 'Three', phone: '(318) 555-0173' },
          appointment: { preferredDate: '2026-11-20', preferredWindow: '14:00-16:30' }
        })
      ),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.210'
    });
    assert.equal(thirdUnverified.status, 429);
    assert.equal(thirdUnverified.body.code, 'RATE_LIMITED');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('remote Google Calendar webhook mode keeps same referenceCode across edits, skips all own holds, verifies customerEmailSent, and fails closed on HTML responses', async () => {
  const webhookCalls = [];
  let failHtmlNextPost = false;
  let failCustomerMailNextPost = false;
  let omitCustomerMailFlagNextPost = false;
  const originalFetch = globalThis.fetch;
  // Intentionally include duplicate & non-exact overlapping Google Calendar holds for the customer's locked window
  const remoteEvents = [
    { date: '2026-11-19', startMinutes: 480, endMinutes: 660 },
    { date: '2026-11-19', startMinutes: 480, endMinutes: 810 }
  ];

  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-deploy-id/exec';
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.startsWith('https://script.google.com/')) {
      if ((init.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ ok: true, busyIntervals: remoteEvents }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      webhookCalls.push(JSON.parse(init.body));
      if (failHtmlNextPost) {
        return new Response('<!DOCTYPE html><html><body>Sign in</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' }
        });
      }
      if (failCustomerMailNextPost) {
        return new Response(JSON.stringify({ ok: true, customerEmailSent: false, customerEmailError: 'Quota limit' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (omitCustomerMailFlagNextPost) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ ok: true, customerEmailSent: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch(url, init);
  };

  try {
    const fixedNow = new Date('2026-11-17T15:00:00Z'); // 47 hours before 2026-11-19 08:00 AM CST
    const webhookService = createIntakeService({
      nowFn: () => fixedNow,
      finishEarlySecret: 'remote-webhook-test-secret-32-chars-minimum'
    });

    const basePayload = {
      customer: {
        firstName: 'Kevin',
        lastName: 'Tester',
        phone: '(318) 555-0177',
        email: 'kevin@example.com',
        notes: 'testing'
      },
      appointment: {
        preferredDate: '2026-11-19',
        preferredWindow: '08:00-11:00'
      },
      quote: {
        serviceCategory: 'residential',
        serviceType: 'deep',
        propertyType: '',
        scopeMode: 'full',
        bedrooms: 3,
        fullBaths: 2,
        halfBaths: 0,
        sqft: 2000,
        additionalInfo: {
          hasPets: 'no',
          lastCleaned: '1-3 Months ago',
          occupancy: 'Occupied, we live there',
          condition: 'Heavy buildup'
        },
        frequency: 'weekly',
        addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
      },
      companyWebsite: ''
    };

    // Simulate editing an already-synced Google Calendar booking using updateToken from prior confirmation
    const { createBookingUpdateToken } = await import('../server/intake-service.mjs');
    const priorToken = createBookingUpdateToken(
      {
        v: 1,
        ref: 'SPS-PRIOR12345',
        date: '2026-11-19',
        startMin: 480,
        endMin: 660,
        updateCount: 0,
        prevTotal: 375,
        exp: Date.parse('2026-11-25T00:00:00Z')
      },
      'remote-webhook-test-secret-32-chars-minimum'
    );

    const updateRes = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        quote: {
          ...basePayload.quote,
          addons: { fridge: 1, fridgeDouble: 1, oven: 0, pets: 0 }
        },
        updateToken: priorToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.88'
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.success, true);
    assert.equal(updateRes.body.referenceCode, 'SPS-PRIOR12345');
    assert.equal(updateRes.body.updateCount, 1);
    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].referenceCode, 'SPS-PRIOR12345');
    assert.equal(webhookCalls[0].previousReferenceCode, 'SPS-PRIOR12345');
    assert.equal(webhookCalls[0].previousDate, '2026-11-19');
    assert.equal(webhookCalls[0].isUpdated, true);
    assert.equal(webhookCalls[0].updateCount, 1);
    assert.equal(webhookCalls[0].previousTotal, 375);
    assert.ok(webhookCalls[0].customerEmail);
    assert.equal(webhookCalls[0].customerEmail.to, 'kevin@example.com');
    assert.ok(webhookCalls[0].recurrence);
    assert.equal(webhookCalls[0].recurrence.isRecurring, true);

    // Also test a Weekly recurring booking edited TWICE in a row (adding Power Wash Window Sets +$100 and Inside Oven +$61.88):
    // verifies previousFrequency='weekly' is sent for Code.gs in-place update, referenceCode stays identical,
    // green + ADDED diff renders for Power Wash Window Sets, and base Deep Clean + specs remain intact.
    const weeklyInitialRes = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        appointment: { preferredDate: '2026-11-24', preferredWindow: '08:00-11:00' },
        quote: { ...basePayload.quote, frequency: 'weekly' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.91'
    });
    assert.equal(weeklyInitialRes.status, 200);
    const weeklyRef = weeklyInitialRes.body.referenceCode;
    const weeklyEdit1Res = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        appointment: { preferredDate: '2026-11-24', preferredWindow: '08:00-11:00' },
        quote: {
          ...basePayload.quote,
          frequency: 'weekly',
          addons: { fridge: 0, fridgeDouble: 0, oven: 0, powerWashWindows: 4, pets: 0 }
        },
        updateToken: weeklyInitialRes.body.updateToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.91'
    });
    assert.equal(weeklyEdit1Res.status, 200);
    assert.equal(weeklyEdit1Res.body.referenceCode, weeklyRef);
    assert.equal(weeklyEdit1Res.body.verifiedEstimate.basePrice, 330);
    assert.equal(weeklyEdit1Res.body.verifiedEstimate.addonsTotal, 100);
    assert.equal(weeklyEdit1Res.body.verifiedEstimate.grandTotal, 430);
    const weeklyEdit1Webhook = webhookCalls[webhookCalls.length - 1];
    assert.equal(weeklyEdit1Webhook.previousFrequency, 'weekly');
    assert.equal(weeklyEdit1Webhook.recurrence.frequency, 'weekly');
    assert.match(weeklyEdit1Webhook.htmlBody, /#16A34A/);
    assert.match(weeklyEdit1Webhook.htmlBody, /\+ ADDED/);
    assert.match(weeklyEdit1Webhook.htmlBody, /Power Wash Window Sets/);
    assert.match(weeklyEdit1Webhook.htmlBody, /Residential Deep Clean/);
    assert.match(weeklyEdit1Webhook.htmlBody, /3 Bed, 2 Full Bath/);

    const weeklyEdit2Res = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        appointment: { preferredDate: '2026-11-24', preferredWindow: '08:00-11:00' },
        quote: {
          ...basePayload.quote,
          frequency: 'weekly',
          addons: { fridge: 0, fridgeDouble: 0, oven: 1, powerWashWindows: 4, pets: 0 }
        },
        updateToken: weeklyEdit1Res.body.updateToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.91'
    });
    assert.equal(weeklyEdit2Res.status, 200);
    assert.equal(weeklyEdit2Res.body.referenceCode, weeklyRef);
    assert.equal(weeklyEdit2Res.body.updateCount, 2);
    assert.equal(weeklyEdit2Res.body.verifiedEstimate.grandTotal, 491.88);
    const weeklyEdit2Webhook = webhookCalls[webhookCalls.length - 1];
    assert.equal(weeklyEdit2Webhook.previousFrequency, 'weekly');
    assert.equal(weeklyEdit2Webhook.recurrence.frequency, 'weekly');
    assert.match(weeklyEdit2Webhook.htmlBody, /Inside Oven Cleaning/);

    // If Apps Script reports customerEmailSent: false, fail closed with 502 EMAIL_DISPATCH_FAILED
    failCustomerMailNextPost = true;
    const customerMailFailRes = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        appointment: { preferredDate: '2026-11-20', preferredWindow: '08:00-11:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.87'
    });
    assert.equal(customerMailFailRes.status, 502);
    const customerMailFailBody = customerMailFailRes.body;
    assert.equal(customerMailFailBody.code, 'EMAIL_DISPATCH_FAILED');
    assert.doesNotMatch(decodeURIComponent(customerMailFailBody.fallbackMailtoUrl), /finish-early|EARLY COMPLETION CONTROL/i);
    assert.doesNotMatch(customerMailFailBody.icsContent || '', /finish-early/i);
    failCustomerMailNextPost = false;

    // If an older Apps Script deployment returns { ok: true } without customerEmailSent: true, fail closed with 502
    omitCustomerMailFlagNextPost = true;
    const staleScriptRes = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        appointment: { preferredDate: '2026-11-23', preferredWindow: '08:00-11:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.86'
    });
    assert.equal(staleScriptRes.status, 502);
    const staleScriptBody = staleScriptRes.body;
    assert.equal(staleScriptBody.code, 'EMAIL_DISPATCH_FAILED');
    assert.doesNotMatch(decodeURIComponent(staleScriptBody.fallbackMailtoUrl), /finish-early|EARLY COMPLETION CONTROL/i);
    omitCustomerMailFlagNextPost = false;

    // If Apps Script returns HTTP 200 HTML (e.g. "Who has access" or MailApp auth outage), fail closed with 502!
    failHtmlNextPost = true;
    const htmlFailureRes = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify({
        ...basePayload,
        appointment: { preferredDate: '2026-11-20', preferredWindow: '11:00-14:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.0.89'
    });
    assert.equal(htmlFailureRes.status, 502);
    assert.equal(htmlFailureRes.body.code, 'EMAIL_DISPATCH_FAILED');
    assert.doesNotMatch(decodeURIComponent(htmlFailureRes.body.fallbackMailtoUrl), /finish-early|EARLY COMPLETION CONTROL/i);
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    globalThis.fetch = originalFetch;
  }
});

test('extra living room, service details validation/diffs, 6 Starting From add-ons with sq-ft scaled Interior Windows, Laundry & Organizing removal, and 50% in-person deposit policy work end-to-end', async () => {
  const fixedNow = new Date('2026-11-04T15:00:00Z');
  const sentEmails = [];
  const service = createIntakeService({
    nowFn: () => fixedNow,
    includeBaselineSchedule: false,
    rateLimitMax: 25,
    finishEarlySecret: 'addons-living-details-secret-32-chars-ok',
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-double' };
    }
  });

  // 1. Authoritative calculation checks: Extra Living Room (+0.5 hr) + all 6 active custom add-ons with sq-ft scaled Interior Windows ($49 at 1,800 sq ft)
  const fullAddonsQuote = calculateAuthoritativeQuote({
    serviceCategory: 'residential',
    serviceType: 'standard',
    propertyType: '',
    scopeMode: 'full',
    serviceDetails: 'Please wipe baseboards in sunroom and polish interior glass.',
    bedrooms: 3,
    fullBaths: 2,
    halfBaths: 1,
    extraLivingRooms: 1,
    sqft: 1800, // 1.5 + 1.5 + 1.0 + 0.25 + 0.5 + 0.8 = 5.55 -> rounds to 5.5 hrs * $50 = $275 base
    additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
    frequency: 'weekly',
    addons: {
      fridge: 1, // 54.99
      fridgeDouble: 1, // 64.99
      oven: 1, // 61.88
      dishes: 1, // 30.00 (Yes/No flat)
      windows: 1, // 49.00 at 1,800 sq ft ($35 * 1.4)
      powerWashWindows: 2, // 50.00
      pets: 0
    }
  });
  assert.equal(fullAddonsQuote.basePrice, 275);
  assert.equal(fullAddonsQuote.windowsUnitPrice, 49);
  assert.equal(fullAddonsQuote.addonsTotal, 310.86);
  assert.equal(fullAddonsQuote.grandTotal, 585.86);

  const validBase = {
    customer: {
      firstName: 'Nadia',
      lastName: 'Comaneci',
      phone: '(318) 555-0131',
      email: 'nadia@example.com',
      notes: 'Side door unlocked.'
    },
    appointment: {
      preferredDate: '2026-11-06',
      preferredWindow: '08:00-11:00'
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      serviceDetails: 'Focus on living area baseboards and inside pantry shelves.',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 1,
      extraLivingRooms: 1,
      sqft: 1800,
      additionalInfo: {
        hasPets: 'no',
        lastCleaned: '1-3 Months ago',
        occupancy: 'Occupied, we live there',
        condition: 'Average, normal use'
      },
      frequency: 'weekly',
      addons: {
        fridge: 0,
        fridgeDouble: 0,
        oven: 0,
        dishes: 1,
        windows: 1,
        powerWashWindows: 0,
        pets: 0
      }
    },
    companyWebsite: ''
  };

  // 2. Bounds & security rejections for extraLivingRooms, serviceDetails, whole-home Interior Windows cap (0|1), and removed Laundry & Organizing keys
  const badLivingRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({ ...validBase, quote: { ...validBase.quote, extraLivingRooms: 5 } }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.10'
  });
  assert.equal(badLivingRes.status, 400);
  assert.equal(badLivingRes.body.code, 'INVALID_PROPERTY_BOUNDS');

  const badWindowRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, addons: { ...validBase.quote.addons, windows: 2 } }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.11'
  });
  assert.equal(badWindowRes.status, 400);
  assert.equal(badWindowRes.body.code, 'INVALID_ADDON_COUNTS');

  const removedLaundryRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, addons: { ...validBase.quote.addons, laundry: 1 } }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.12'
  });
  assert.equal(removedLaundryRes.status, 400);
  assert.equal(removedLaundryRes.body.code, 'INVALID_ADDONS');

  const removedOrganizingRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, addons: { ...validBase.quote.addons, organizing: 1 } }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.12'
  });
  assert.equal(removedOrganizingRes.status, 400);
  assert.equal(removedOrganizingRes.body.code, 'INVALID_ADDONS');

  const tooLongDetailsRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, serviceDetails: 'a'.repeat(501) }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.13'
  });
  assert.equal(tooLongDetailsRes.status, 400);
  assert.equal(tooLongDetailsRes.body.code, 'INVALID_SERVICE_DETAILS');

  const phishingDetailsRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, serviceDetails: 'Check list at https://evil-site.example/list' }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.14'
  });
  assert.equal(phishingDetailsRes.status, 400);
  assert.equal(phishingDetailsRes.body.code, 'PHISHING_LINK_REJECTED');

  const cardDetailsRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, serviceDetails: 'Bill 4532 0151 1283 0366 for extras' }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.15'
  });
  assert.equal(cardDetailsRes.status, 400);
  assert.equal(cardDetailsRes.body.code, 'SENSITIVE_DATA_REJECTED');

  // 3. Valid submission saves extraLivingRooms, serviceDetails, Interior Windows ($49 at 1,800 sq ft), and includes 50% deposit + flexible window policy
  const okRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(validBase),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.20'
  });
  assert.equal(okRes.status, 200);
  // 275 + 30.00 + 49.00 = 354.00
  assert.equal(okRes.body.verifiedEstimate.addonsTotal, 79);
  assert.equal(okRes.body.verifiedEstimate.grandTotal, 354);
  assert.match(okRes.body.message, /50% deposit is required in person/i);
  assert.doesNotMatch(okRes.body.message, /\bHours?\b/i);

  const initialEmail = sentEmails[sentEmails.length - 1].emailPackage;
  assert.match(initialEmail.textBody, /1 Extra Living Room/);
  assert.match(initialEmail.textBody, /Focus on living area baseboards and inside pantry shelves/);
  assert.match(initialEmail.textBody, /50% Deposit Required In Person/);
  assert.match(initialEmail.textBody, /Dishes \(\$30\)/);
  assert.doesNotMatch(initialEmail.textBody, /\b1x\s+Dishes\b/i);
  assert.match(initialEmail.customerConfirmation.htmlBody, /Focus on living area baseboards and inside pantry shelves/);
  assert.match(initialEmail.customerConfirmation.htmlBody, /50% deposit is required in person/i);
  assert.match(initialEmail.customerConfirmation.htmlBody, /Dishes \(\$30\)/);
  assert.doesNotMatch(initialEmail.customerConfirmation.htmlBody, /\b1x\s+Dishes\b/i);
  assert.match(initialEmail.customerConfirmation.htmlBody, /Interior Windows \(\$49 scaled for 1,800 sq ft\)/);
  assert.doesNotMatch(initialEmail.customerConfirmation.htmlBody, /Organizing per Area|Laundry/i);
  assert.doesNotMatch(initialEmail.customerConfirmation.htmlBody, /Est\. Cleaning Time:/i);
  assert.match(initialEmail.icsContent, /50% deposit required in person/i);

  // 4. Editing via updateToken locks extraLivingRooms and prevents downgrading Interior Windows, while allowing additions & serviceDetails edits
  const downgradeLivingRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: { ...validBase.quote, extraLivingRooms: 0 },
      updateToken: okRes.body.updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.20'
  });
  assert.equal(downgradeLivingRes.status, 400);
  assert.equal(downgradeLivingRes.body.code, 'DOWNGRADE_NOT_PERMITTED');

  const downgradeWindowsRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: {
        ...validBase.quote,
        addons: { ...validBase.quote.addons, windows: 0 }
      },
      updateToken: okRes.body.updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.20'
  });
  assert.equal(downgradeWindowsRes.status, 400);
  assert.equal(downgradeWindowsRes.body.code, 'DOWNGRADE_NOT_PERMITTED');

  const addPowerWashEdit = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...validBase,
      quote: {
        ...validBase.quote,
        serviceDetails: 'Focus on living area baseboards, pantry shelves, and patio glass.',
        addons: { ...validBase.quote.addons, powerWashWindows: 2 }
      },
      updateToken: okRes.body.updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.2.20'
  });
  assert.equal(addPowerWashEdit.status, 200);
  assert.equal(addPowerWashEdit.body.verifiedEstimate.grandTotal, 404);
  const editedEmail = sentEmails[sentEmails.length - 1].emailPackage;
  assert.match(editedEmail.htmlBody, /Power Wash Window Sets/);
  assert.match(editedEmail.htmlBody, /from \$25\/set/);
  assert.match(editedEmail.htmlBody, /Details on What Is Needed/);
  assert.doesNotMatch(editedEmail.customerConfirmation.htmlBody, /Estimated Cleaning Duration/i);
});


test('weekly-anchor hybrid pricing, Commercial-only Overnight Mon-Fri tentative scheduling, midnight-crossing .ics, and daytime vs overnight isolation', async () => {
  // 1. Hybrid pricing formula across $250 residential base, $400 larger residential base, Airbnb turnover, and Commercial overnight
  const resBaseQuote = (frequency) => calculateAuthoritativeQuote({
    serviceCategory: 'residential',
    serviceType: 'standard',
    propertyType: '',
    scopeMode: 'full',
    bedrooms: 3,
    fullBaths: 2,
    halfBaths: 0,
    sqft: 2000,
    additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
    frequency,
    addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
  });
  assert.equal(resBaseQuote('weekly').grandTotal, 250);
  assert.equal(resBaseQuote('weekly').frequencySurcharge, 0);
  assert.equal(resBaseQuote('biweekly').frequencySurcharge, 38);
  assert.equal(resBaseQuote('biweekly').grandTotal, 288);
  assert.equal(resBaseQuote('monthly').frequencySurcharge, 63);
  assert.equal(resBaseQuote('monthly').grandTotal, 313);
  assert.equal(resBaseQuote('onetime').frequencySurcharge, 75);
  assert.equal(resBaseQuote('onetime').grandTotal, 325);

  const largeBaseQuote = (frequency) => calculateAuthoritativeQuote({
    serviceCategory: 'residential',
    serviceType: 'standard',
    propertyType: '',
    scopeMode: 'full',
    bedrooms: 5,
    fullBaths: 4,
    halfBaths: 0,
    sqft: 3000, // 1.5 + 2.5 + 2.0 + 2.0 = 8 hrs * $50 = $400 base
    additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
    frequency,
    addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
  });
  assert.equal(largeBaseQuote('weekly').grandTotal, 400);
  assert.equal(largeBaseQuote('biweekly').frequencySurcharge, 60);
  assert.equal(largeBaseQuote('biweekly').grandTotal, 460);
  assert.equal(largeBaseQuote('monthly').frequencySurcharge, 100);
  assert.equal(largeBaseQuote('monthly').grandTotal, 500);
  assert.equal(largeBaseQuote('onetime').frequencySurcharge, 120);
  assert.equal(largeBaseQuote('onetime').grandTotal, 520);

  const airbnbTurnover = calculateAuthoritativeQuote({
    serviceCategory: 'airbnb',
    serviceType: 'airbnb',
    propertyType: '',
    scopeMode: 'full',
    bedrooms: 3,
    fullBaths: 2,
    halfBaths: 0,
    sqft: 2000,
    additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
    frequency: 'turnover',
    addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
  });
  assert.equal(airbnbTurnover.basePrice, 250);
  assert.equal(airbnbTurnover.frequencySurcharge, 0);
  assert.equal(airbnbTurnover.grandTotal, 250);

  const commercialOvernightQuote = calculateAuthoritativeQuote({
    serviceCategory: 'commercial',
    serviceType: 'commercial',
    propertyType: '',
    scopeMode: 'full',
    bedrooms: 3,
    fullBaths: 2,
    halfBaths: 0,
    sqft: 1800,
    additionalInfo: { hasPets: '', lastCleaned: '', occupancy: '', condition: '' },
    frequency: 'overnight',
    addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
  });
  assert.equal(commercialOvernightQuote.basePrice, 0);
  assert.equal(commercialOvernightQuote.frequencySurcharge, 0);
  assert.equal(commercialOvernightQuote.grandTotal, 0);
  assert.equal(commercialOvernightQuote.customQuoteAtWalkthrough, true);
  assert.equal(commercialOvernightQuote.priceDisplay, 'Custom Quote at Walkthrough');

  // 2. Non-commercial overnight requests fail closed; window mismatches fail closed
  let activeNow = new Date('2026-11-04T15:00:00Z');
  const sentEmails = [];
  const service = createIntakeService({
    nowFn: () => activeNow,
    includeBaselineSchedule: false,
    rateLimitMax: 20,
    finishEarlySecret: 'overnight-test-secret-minimum-32-chars-ok',
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-double' };
    }
  });

  const nonCommercialOvernight = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      customer: {
        firstName: 'Sam',
        lastName: 'Homeowner',
        phone: '(318) 555-0141',
        email: 'sam@example.com',
        notes: ''
      },
      appointment: { preferredDate: '2026-11-06', preferredWindow: '21:00-01:00' },
      quote: {
        serviceCategory: 'residential',
        serviceType: 'standard',
        scopeMode: 'full',
        bedrooms: 3,
        fullBaths: 2,
        halfBaths: 0,
        sqft: 2000,
        additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
        frequency: 'overnight',
        addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
      },
      companyWebsite: ''
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.1.10'
  });
  assert.equal(nonCommercialOvernight.status, 400);
  assert.equal(nonCommercialOvernight.body.code, 'OVERNIGHT_COMMERCIAL_ONLY');

  const commercialDaytimeWithOvernightWin = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      customer: {
        firstName: 'Pat',
        lastName: 'Manager',
        phone: '(318) 555-0142',
        email: 'pat@example.com',
        notes: ''
      },
      appointment: { preferredDate: '2026-11-06', preferredWindow: '21:00-01:00' },
      quote: {
        serviceCategory: 'commercial',
        serviceType: 'commercial',
        scopeMode: 'full',
        frequency: 'weekly',
        addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
      },
      companyWebsite: ''
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.1.11'
  });
  assert.equal(commercialDaytimeWithOvernightWin.status, 400);
  assert.equal(commercialDaytimeWithOvernightWin.body.code, 'INVALID_ARRIVAL_WINDOW');

  const commercialOvernightWithDayWin = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      customer: {
        firstName: 'Pat',
        lastName: 'Manager',
        phone: '(318) 555-0142',
        email: 'pat@example.com',
        notes: ''
      },
      appointment: { preferredDate: '2026-11-06', preferredWindow: '08:00-11:00' },
      quote: {
        serviceCategory: 'commercial',
        serviceType: 'commercial',
        scopeMode: 'full',
        frequency: 'overnight',
        addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
      },
      companyWebsite: ''
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.1.12'
  });
  assert.equal(commercialOvernightWithDayWin.status, 400);
  assert.equal(commercialOvernightWithDayWin.body.code, 'INVALID_ARRIVAL_WINDOW');

  // 3. Valid Commercial Overnight Mon-Fri booking (9:00 PM - 1:00 AM crossing midnight to Nov 7)
  const overnightBookRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      customer: {
        firstName: 'Dana',
        lastName: 'Director',
        phone: '(318) 555-0190',
        email: 'dana@example.com',
        notes: 'Suite 200 lobby and executive conference rooms.'
      },
      appointment: { preferredDate: '2026-11-06', preferredWindow: '21:00-01:00' },
      quote: {
        serviceCategory: 'commercial',
        serviceType: 'commercial',
        scopeMode: 'full',
        frequency: 'overnight',
        addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
      },
      companyWebsite: ''
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.1.13'
  });
  assert.equal(overnightBookRes.status, 200);
  assert.equal(overnightBookRes.body.verifiedEstimate.basePrice, 0);
  assert.equal(overnightBookRes.body.verifiedEstimate.frequencySurcharge, 0);
  assert.equal(overnightBookRes.body.verifiedEstimate.grandTotal, 0);
  assert.equal(overnightBookRes.body.verifiedEstimate.customQuoteAtWalkthrough, true);
  assert.equal(overnightBookRes.body.verifiedEstimate.priceDisplay, 'Custom Quote at Walkthrough');
  assert.equal(overnightBookRes.body.verifiedEstimate.isOvernight, true);
  assert.equal(overnightBookRes.body.appointment.isOvernight, true);
  assert.equal(overnightBookRes.body.appointment.scheduledEndLabel, '1:00 AM');
  assert.equal(overnightBookRes.body.appointment.endIso, '2026-11-07T01:00:00-06:00');
  assert.match(overnightBookRes.body.message, /\(318\) 564-4360/);

  const overnightEmail = sentEmails[sentEmails.length - 1].emailPackage;
  assert.match(overnightEmail.subject, /\[TENTATIVE OVERNIGHT REQUEST\]/);
  assert.doesNotMatch(overnightEmail.icsContent, /RRULE:/);
  assert.match(overnightEmail.icsContent, /DTSTART;TZID=America\/Chicago:20261106T210000/);
  assert.match(overnightEmail.icsContent, /DTEND;TZID=America\/Chicago:20261107T010000/);
  assert.match(overnightEmail.icsContent, /Custom Quote at Walkthrough/);
  assert.doesNotMatch(overnightEmail.icsContent, /\$\d+/);
  assert.match(overnightEmail.htmlBody, /SPECIAL OVERNIGHT COMMERCIAL REQUEST/);
  assert.match(overnightEmail.htmlBody, /Custom Quote at Walkthrough/);
  assert.doesNotMatch(overnightEmail.textBody, /\$\d+/);
  assert.doesNotMatch(overnightEmail.htmlBody, /\$\d+/);
  assert.match(overnightEmail.customerConfirmation.subject, /\[TENTATIVE OVERNIGHT REQUEST\]/);
  assert.match(overnightEmail.customerConfirmation.htmlBody, /\(318\) 564-4360/);
  assert.match(overnightEmail.customerConfirmation.htmlBody, /Custom Quote at Walkthrough/);
  assert.doesNotMatch(overnightEmail.customerConfirmation.textBody, /\$\d+/);
  assert.doesNotMatch(overnightEmail.customerConfirmation.htmlBody, /\$\d+/);
  assert.equal(sentEmails[sentEmails.length - 1].record.appointment.recurrence.isRecurring, false);

  // Verify daytime slots stay AVAILABLE on 2026-11-06 and next Friday overnight does NOT auto-recur
  const availCheck = service.getCalendarAvailability();
  const nov06 = availCheck.availableDates.find(d => d.date === '2026-11-06');
  const nov13 = availCheck.availableDates.find(d => d.date === '2026-11-13');
  assert.ok(nov06 && nov13);
  assert.equal(nov06.openSlotCount, 3);
  assert.equal(nov06.overnightSlots.find(s => s.slotId === '21:00-01:00').status, 'BOOKED');
  assert.equal(nov06.overnightSlots.find(s => s.slotId === '18:00-22:00').status, 'BOOKED'); // overlaps 9 PM - 10 PM
  assert.equal(nov06.overnightSlots.find(s => s.slotId === '23:00-03:00').status, 'BOOKED'); // overlaps 11 PM - 1 AM
  assert.equal(nov13.overnightSlots.find(s => s.slotId === '21:00-01:00').status, 'AVAILABLE');
  const upcomingNightChip = availCheck.upcomingBookings.find(b => b.date === '2026-11-06' && b.slotId === '21:00-01:00');
  assert.ok(upcomingNightChip && upcomingNightChip.isOvernight === true);

  // 4. Finish-Early works cleanly post-midnight (12:20 AM CST on Nov 7 = 2026-11-07T06:20:00Z)
  activeNow = new Date('2026-11-07T06:20:00Z');
  const finishEarlyToken = new URL(overnightEmail.finishEarlyUrl).searchParams.get('token');
  const finishNightEarly = await service.processFinishEarlyRequest({
    method: 'POST',
    rawBody: JSON.stringify({ token: finishEarlyToken, mode: 'now' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.1.14'
  });
  assert.equal(finishNightEarly.status, 200);
  assert.equal(finishNightEarly.body.actualFinishLabel, '12:20 AM');
  assert.equal(finishNightEarly.body.earlyEndLabel, '1:00 AM');

  // 5. Remote Google Calendar doGet sync marks overnight interval booked while preserving daytime availability
  const origFetch = globalThis.fetch;
  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-overnight-sync/exec';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://script.google.com/') && (init.method || 'GET').toUpperCase() === 'GET') {
      return new Response(JSON.stringify({
        ok: true,
        busyIntervals: [
          { date: '2026-11-12', startMinutes: 1260, endMinutes: 1500 } // 9:00 PM - 1:00 AM (+1 day)
        ]
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return origFetch(url, init);
  };
  try {
    const remoteSyncService = createIntakeService({
      nowFn: () => new Date('2026-11-04T15:00:00Z'),
      includeBaselineSchedule: false
    });
    const remoteAvail = await remoteSyncService.getCalendarAvailabilityAsync();
    const nov12 = remoteAvail.availableDates.find((d) => d.date === '2026-11-12');
    assert.ok(nov12);
    assert.equal(nov12.openSlotCount, 3); // Daytime slots unaffected
    assert.equal(nov12.overnightSlots.find((s) => s.slotId === '21:00-01:00').status, 'BOOKED');
    assert.equal(nov12.overnightSlots.find((s) => s.slotId === '18:00-22:00').status, 'BOOKED');
    assert.equal(nov12.overnightSlots.find((s) => s.slotId === '23:00-03:00').status, 'BOOKED');
    const remoteNightChip = remoteAvail.upcomingBookings.find(
      (b) => b.date === '2026-11-12' && b.slotId === '21:00-01:00'
    );
    assert.ok(remoteNightChip && remoteNightChip.isOvernight === true);
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    globalThis.fetch = origFetch;
  }
});

test('Commercial Walkthrough updates emit METHOD:PUBLISH ICS, tolerate isolated calendarSyncError when both emails succeed, and fail closed when ownerEmailSent is false', async () => {
  const originalFetch = globalThis.fetch;
  const webhookCalls = [];
  let nextWebhookPayload = {
    ok: true,
    scriptVersion: '2026-11-v6',
    ownerEmailSent: true,
    customerEmailSent: true,
    calendarSynced: true,
    calendarSyncMode: 'created',
    calendarVerified: true
  };

  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-v6-walkthrough-update/exec';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://script.google.com/')) {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ ok: true, busyIntervals: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      webhookCalls.push(JSON.parse(init.body));
      return new Response(JSON.stringify(nextWebhookPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch(url, init);
  };

  try {
    const service = createIntakeService({
      nowFn: () => new Date('2026-11-28T15:00:00Z'),
      includeBaselineSchedule: false,
      rateLimitMax: 25,
      finishEarlySecret: 'commercial-walkthrough-v6-secret-32-chars'
    });

    const initialPayload = {
      customer: {
        firstName: 'Jordan',
        lastName: 'Tester',
        phone: '(318) 555-0142',
        email: 'jordan@example.com',
        notes: ''
      },
      appointment: {
        preferredDate: '2026-12-14',
        preferredWindow: '11:00-14:00'
      },
      quote: {
        serviceCategory: 'commercial',
        serviceType: 'commercial',
        propertyType: '',
        scopeMode: 'full',
        bedrooms: 3,
        fullBaths: 2,
        halfBaths: 0,
        sqft: 2000,
        additionalInfo: { hasPets: '', lastCleaned: '', occupancy: '', condition: '' },
        frequency: 'weekly',
        addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 }
      },
      companyWebsite: ''
    };

    const initialRes = await service.processEstimateRequest({
      rawBody: JSON.stringify(initialPayload),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.2.10'
    });
    assert.equal(initialRes.status, 200);
    assert.equal(initialRes.body.success, true);
    assert.equal(initialRes.body.verifiedEstimate.customQuoteAtWalkthrough, true);
    assert.equal(initialRes.body.verifiedEstimate.priceDisplay, 'Custom Quote at Walkthrough');
    assert.match(initialRes.body.icsContent, /METHOD:PUBLISH/);
    assert.doesNotMatch(initialRes.body.icsContent, /METHOD:REQUEST/);
    assert.doesNotMatch(initialRes.body.icsContent, /ORGANIZER;/);
    assert.doesNotMatch(initialRes.body.icsContent, /ATTENDEE;/);
    assert.match(initialRes.body.icsContent, /STATUS:CONFIRMED/);
    assert.match(initialRes.body.icsContent, /SEQUENCE:0/);
    assert.match(initialRes.body.icsContent, /RRULE:FREQ=WEEKLY/);

    // Edit request adding Customer Notes, simulating isolated calendarSyncError while both emails succeeded
    nextWebhookPayload = {
      ok: true,
      scriptVersion: '2026-11-v6',
      ownerEmailSent: true,
      customerEmailSent: true,
      calendarSynced: false,
      calendarSyncMode: 'error',
      calendarSyncError: 'Transient CalendarApp quota error',
      calendarVerified: false
    };

    const updatedRes = await service.processEstimateRequest({
      rawBody: JSON.stringify({
        ...initialPayload,
        customer: {
          ...initialPayload.customer,
          notes: 'Testing again'
        },
        updateToken: initialRes.body.updateToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.2.10'
    });
    assert.equal(updatedRes.status, 200);
    assert.equal(updatedRes.body.success, true);
    assert.equal(updatedRes.body.referenceCode, initialRes.body.referenceCode);
    assert.equal(updatedRes.body.isUpdated, true);
    assert.equal(updatedRes.body.updateCount, 1);
    assert.match(updatedRes.body.icsContent, /METHOD:PUBLISH/);
    assert.match(updatedRes.body.icsContent, /SEQUENCE:1/);
    assert.doesNotMatch(updatedRes.body.icsContent, /METHOD:REQUEST|ORGANIZER;|ATTENDEE;|finish-early/i);

    const updateWebhook = webhookCalls[webhookCalls.length - 1];
    assert.equal(updateWebhook.previousReferenceCode, initialRes.body.referenceCode);
    assert.equal(updateWebhook.previousDate, '2026-12-14');
    assert.equal(updateWebhook.previousFrequency, 'weekly');
    assert.equal(updateWebhook.recurrence.frequency, 'weekly');
    assert.match(updateWebhook.htmlBody, /\+ ADDED/);
    assert.match(updateWebhook.htmlBody, /Testing again/);
    assert.match(updateWebhook.htmlBody, /Custom Quote at Walkthrough/);

    // Fail closed if Apps Script reports ownerEmailSent: false
    nextWebhookPayload = {
      ok: true,
      scriptVersion: '2026-11-v6',
      ownerEmailSent: false,
      ownerEmailError: 'MailApp daily quota exceeded',
      customerEmailSent: true
    };
    const ownerFailRes = await service.processEstimateRequest({
      rawBody: JSON.stringify({
        ...initialPayload,
        appointment: { preferredDate: '2026-12-15', preferredWindow: '11:00-14:00' }
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.2.11'
    });
    assert.equal(ownerFailRes.status, 502);
    assert.equal(ownerFailRes.body.code, 'EMAIL_DISPATCH_FAILED');
    assert.doesNotMatch(decodeURIComponent(ownerFailRes.body.fallbackMailtoUrl), /finish-early/i);
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    globalThis.fetch = originalFetch;
  }
});

test('proactive booking-loop, stale-token replay, injection, host-poisoning, webhookAuth, and IP-spoofing defenses hold', async () => {
  const { MAX_UPDATES_PER_BOOKING, resolveClientIp } = await import('../server/intake-service.mjs');
  assert.equal(MAX_UPDATES_PER_BOOKING, 5);

  // 1. Trusted IP resolution ignores spoofed leftmost X-Forwarded-For entries
  assert.equal(
    resolveClientIp({
      headers: {
        'x-forwarded-for': '203.0.113.99, 198.51.100.7',
        'x-vercel-forwarded-for': '198.51.100.7'
      },
      socket: { remoteAddress: '127.0.0.1' }
    }),
    '198.51.100.7'
  );
  assert.equal(
    resolveClientIp({
      headers: { 'x-forwarded-for': '1.1.1.1, 198.51.100.8' },
      socket: { remoteAddress: '127.0.0.1' }
    }),
    '198.51.100.8'
  );

  const sentEmails = [];
  const service = createIntakeService({
    nowFn: () => new Date('2026-11-28T15:00:00Z'),
    includeBaselineSchedule: false,
    rateLimitMax: 25,
    finishEarlySecret: 'proactive-audit-test-secret-32-chars-ok',
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-double' };
    }
  });

  const makeValid = (overrides = {}) => ({
    customer: {
      firstName: 'Alex',
      lastName: 'Morgan',
      phone: '(318) 555-0188',
      email: 'alex.morgan@example.com',
      notes: '',
      ...(overrides.customer || {})
    },
    appointment: {
      preferredDate: '2026-12-16',
      preferredWindow: '08:00-11:00',
      ...(overrides.appointment || {})
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      serviceDetails: '',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      extraLivingRooms: 0,
      sqft: 1800,
      additionalInfo: {
        hasPets: 'no',
        lastCleaned: 'Within the last month',
        occupancy: 'Occupied, we live there',
        condition: 'Well maintained'
      },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 },
      ...(overrides.quote || {})
    },
    companyWebsite: ''
  });

  // 2. Injection guards on serviceDetails (URLs, payment cards, HTML tags) & rejection of removed scopeMode='specific'
  const phishDetails = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makeValid({
        quote: { serviceDetails: 'Check https://evil-phish.xyz/login' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.5.1'
  });
  assert.equal(phishDetails.status, 400);
  assert.equal(phishDetails.body.code, 'PHISHING_LINK_REJECTED');

  const cardDetails = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makeValid({
        quote: { serviceDetails: 'Card 4111-1111-1111-1111' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.5.1'
  });
  assert.equal(cardDetails.status, 400);
  assert.equal(cardDetails.body.code, 'SENSITIVE_DATA_REJECTED');

  const rejectedSpecific = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makeValid({
        quote: { scopeMode: 'specific' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.5.1'
  });
  assert.equal(rejectedSpecific.status, 400);
  assert.equal(rejectedSpecific.body.code, 'INVALID_SCOPE_MODE');

  const tagDetails = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makeValid({ quote: { serviceDetails: '<script>alert(1)</script>' } })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.5.1'
  });
  assert.equal(tagDetails.status, 400);
  assert.equal(tagDetails.body.code, 'INVALID_SERVICE_DETAILS');

  // 3. Host / X-Forwarded-Host / Origin spoofing cannot poison owner Finish-Early link
  const origPublicSite = process.env.PUBLIC_SITE_URL;
  delete process.env.PUBLIC_SITE_URL;
  try {
    const initialRes = await service.processEstimateRequest({
      rawBody: JSON.stringify(makeValid()),
      headers: {
        'content-type': 'application/json',
        'x-forwarded-host': 'attacker.evil.example',
        origin: 'https://attacker.evil.example'
      },
      clientIp: '10.0.5.2'
    });
    assert.equal(initialRes.status, 200);
    const finishUrl = new URL(sentEmails[sentEmails.length - 1].emailPackage.finishEarlyUrl);
    assert.equal(finishUrl.origin, 'https://www.smartsprosolutions.com');

    // 4. Stale-token replay downgrade attack blocked (409 STALE_UPDATE_TOKEN)
    const tokenV0 = initialRes.body.updateToken;
    const upgrade1 = await service.processEstimateRequest({
      rawBody: JSON.stringify({
        ...makeValid({ quote: { addons: { fridge: 1, fridgeDouble: 0, oven: 0, pets: 0 } } }),
        updateToken: tokenV0
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.5.2'
    });
    assert.equal(upgrade1.status, 200);
    assert.equal(upgrade1.body.updateCount, 1);

    // Replaying tokenV0 (which had lower total) to roll back the fridge add-on must fail with 409
    const staleReplay = await service.processEstimateRequest({
      rawBody: JSON.stringify({
        ...makeValid({ quote: { addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 } } }),
        updateToken: tokenV0
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.5.2'
    });
    assert.equal(staleReplay.status, 409);
    assert.equal(staleReplay.body.code, 'STALE_UPDATE_TOKEN');

    // 5. Unlimited edit loop capped at MAX_UPDATES_PER_BOOKING (5 edits) -> 6th returns 400 MAX_UPDATES_REACHED
    let activeToken = upgrade1.body.updateToken;
    for (let i = 2; i <= MAX_UPDATES_PER_BOOKING; i++) {
      const nextEdit = await service.processEstimateRequest({
        rawBody: JSON.stringify({
          ...makeValid({ quote: { addons: { fridge: i, fridgeDouble: 0, oven: 0, pets: 0 } } }),
          updateToken: activeToken
        }),
        headers: { 'content-type': 'application/json' },
        clientIp: '10.0.5.2'
      });
      assert.equal(nextEdit.status, 200);
      assert.equal(nextEdit.body.updateCount, i);
      activeToken = nextEdit.body.updateToken;
    }

    const sixthEdit = await service.processEstimateRequest({
      rawBody: JSON.stringify({
        ...makeValid({
          customer: { notes: 'One more edit past cap' },
          quote: { addons: { fridge: 5, fridgeDouble: 0, oven: 0, pets: 0 } }
        }),
        updateToken: activeToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.5.2'
    });
    assert.equal(sixthEdit.status, 400);
    assert.equal(sixthEdit.body.code, 'MAX_UPDATES_REACHED');
  } finally {
    if (origPublicSite !== undefined) process.env.PUBLIC_SITE_URL = origPublicSite;
  }

  // 6. Webhook body includes HMAC-SHA256 webhookAuth when EMAIL_WEBHOOK_SECRET is configured
  const origFetch = globalThis.fetch;
  const capturedBodies = [];
  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-hmac-body-auth/exec';
  process.env.EMAIL_WEBHOOK_SECRET = 'test-shared-webhook-secret-32-chars-ok';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://script.google.com/')) {
      if ((init.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ ok: true, busyIntervals: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      capturedBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, ownerEmailSent: true, customerEmailSent: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return origFetch(url, init);
  };
  try {
    const webhookService = createIntakeService({
      nowFn: () => new Date('2026-11-28T15:00:00Z'),
      includeBaselineSchedule: false,
      finishEarlySecret: 'proactive-webhook-secret-32-chars-ok'
    });
    const res = await webhookService.processEstimateRequest({
      rawBody: JSON.stringify(makeValid({ appointment: { preferredDate: '2026-12-17', preferredWindow: '11:00-14:00' } })),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.0.5.9'
    });
    assert.equal(res.status, 200);
    assert.equal(capturedBodies.length, 1);
    assert.ok(capturedBodies[0].webhookAuth);
    assert.match(capturedBodies[0].webhookAuth.ts, /^\d+$/);
    assert.match(capturedBodies[0].webhookAuth.sig, /^[0-9a-f]{64}$/);
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    delete process.env.EMAIL_WEBHOOK_SECRET;
    globalThis.fetch = origFetch;
  }
});

test('anti-spam, anti-injection, Vercel body-getter safety, alias/phone rate-limit, and calendar DoS defenses hold', async () => {
  const {
    MAX_BODY_BYTES,
    canonicalizeEmailForRateLimit,
    isValidStrictEmailSyntax,
    readBoundedBody
  } = await import('../server/intake-service.mjs');

  // 1. readBoundedBody safely streams raw bytes without triggering lazy req.body getters, handles pre-parsed objects, and fast-fails oversized Content-Length
  let lazyGetterInvoked = false;
  const unreadStreamReq = {
    headers: { 'content-length': '24' },
    readableEnded: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('{"hello":"world"}', 'utf8');
    }
  };
  Object.defineProperty(unreadStreamReq, 'body', {
    get() {
      lazyGetterInvoked = true;
      throw new Error('Lazy req.body getter must not run before raw stream');
    }
  });
  assert.equal(await readBoundedBody(unreadStreamReq), '{"hello":"world"}');
  assert.equal(lazyGetterInvoked, false);

  const preParsedReq = { headers: {}, readableEnded: true };
  Object.defineProperty(preParsedReq, 'body', {
    get() {
      return { ok: true, count: 2 };
    }
  });
  assert.equal(await readBoundedBody(preParsedReq), '{"ok":true,"count":2}');

  const oversizedHeaderReq = {
    headers: { 'content-length': String(MAX_BODY_BYTES + 500) },
    readableEnded: false,
    async *[Symbol.asyncIterator]() {
      throw new Error('Stream should not be read when Content-Length exceeds limit');
    }
  };
  assert.ok(Buffer.byteLength(await readBoundedBody(oversizedHeaderReq), 'utf8') > MAX_BODY_BYTES);

  // 2. Email syntax & anti-mail-bombing canonicalization (+tag and Gmail dot aliases)
  assert.equal(canonicalizeEmailForRateLimit('J.o.h.n.Doe+promo1@googlemail.com'), 'johndoe@gmail.com');
  assert.equal(canonicalizeEmailForRateLimit('victim+spam99@example.com'), 'victim@example.com');
  assert.equal(isValidStrictEmailSyntax('valid.user+tag@example.com'), true);
  assert.equal(isValidStrictEmailSyntax('double..dot@example.com'), false);
  assert.equal(isValidStrictEmailSyntax('user@-badhost.com'), false);
  assert.equal(isValidStrictEmailSyntax('user@host.123'), false);
  assert.equal(isValidStrictEmailSyntax('user\u202E@example.com'), false);

  // 3. Expanded SSRF webhook URL checks (single-label intranet & reserved TLDs)
  assert.equal(isSafeWebhookUrl('https://intranet/webhook'), false);
  assert.equal(isSafeWebhookUrl('https://calendar.internal/exec'), false);
  assert.equal(isSafeWebhookUrl('https://hook.arpa/exec'), false);
  assert.equal(isSafeWebhookUrl('https://hook.invalid/exec'), false);

  let nowMs = Date.parse('2026-11-18T15:00:00Z');
  const sentEmails = [];
  const service = createIntakeService({
    nowFn: () => new Date(nowMs),
    rateLimitMax: 2,
    finishEarlySecret: 'hardened-posture-test-secret-32-chars-ok',
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-double' };
    }
  });

  const makePayload = (overrides = {}) => ({
    customer: {
      firstName: 'Claire',
      lastName: 'Boucher',
      phone: '(318) 555-0131',
      email: 'claire@example.com',
      notes: '',
      ...(overrides.customer || {})
    },
    appointment: {
      preferredDate: '2026-11-23',
      preferredWindow: '08:00-11:00',
      ...(overrides.appointment || {})
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      serviceDetails: '',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      extraLivingRooms: 0,
      sqft: 1800,
      additionalInfo: {
        hasPets: 'no',
        lastCleaned: '1-3 Months ago',
        occupancy: 'Occupied, we live there',
        condition: 'Average, normal use'
      },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, pets: 0 },
      ...(overrides.quote || {})
    },
    companyWebsite: ''
  });

  // 4. HTML tag injection in customer.notes (Google Calendar description sink) is rejected
  const htmlInNotes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({ customer: { notes: 'Click <a href="tel:999">here</a>' } })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.0.1'
  });
  assert.equal(htmlInNotes.status, 400);
  assert.equal(htmlInNotes.body.code, 'INVALID_NOTES');

  // 5. Unicode Bidi override / zero-width spoofing rejected across fields
  const bidiName = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({ customer: { firstName: 'Al\u202Eex' } })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.0.1'
  });
  assert.equal(bidiName.status, 400);
  assert.equal(bidiName.body.code, 'INVALID_FIRST_NAME');

  const zwspNotes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({ customer: { notes: 'Hidden\u200Btext' } })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.0.2'
  });
  assert.equal(zwspNotes.status, 400);
  assert.equal(zwspNotes.body.code, 'INVALID_NOTES');

  // 6. Bare spam domains, obfuscated [dot] domains, and BBCode links rejected, while @domain email in notes is permitted
  for (const [idx, badNote] of [
    'Boost rankings at cheap-seo-agency.xyz today',
    'Claim bonus at casino-bonus [dot] com now',
    'Visit [url=evil]promo[/url] for discount'
  ].entries()) {
    const res = await service.processEstimateRequest({
      rawBody: JSON.stringify(makePayload({ customer: { notes: badNote } })),
      headers: { 'content-type': 'application/json' },
      clientIp: `10.9.1.${idx + 1}`
    });
    assert.equal(res.status, 400, badNote);
    assert.equal(res.body.code, 'PHISHING_LINK_REJECTED', badNote);
  }

  // 7. Alarm/gate codes & SSNs in notes/serviceDetails rejected without echoing secret
  for (const [idx, secretNote] of [
    'Gate code is #4829',
    'Alarm pin: 9182',
    'My SSN: 123-45-6789'
  ].entries()) {
    const res = await service.processEstimateRequest({
      rawBody: JSON.stringify(makePayload({ customer: { notes: secretNote } })),
      headers: { 'content-type': 'application/json' },
      clientIp: `10.9.2.${idx + 1}`
    });
    assert.equal(res.status, 400, secretNote);
    assert.equal(res.body.code, 'SENSITIVE_DATA_REJECTED', secretNote);
    assert.doesNotMatch(JSON.stringify(res.body), /4829|9182|123-45-6789/);
  }

  // 8. Expanded disposable domains rejected
  const burner2 = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({ customer: { email: 'bot@burnermail.io' } })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.3.1'
  });
  assert.equal(burner2.status, 400);
  assert.equal(burner2.body.code, 'UNVERIFIED_EMAIL_DOMAIN');

  // 9. Cross-site Sec-Fetch-Mode (no-cors / navigate) and foreign Referer rejected with 403
  const noCorsProbe = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload()),
    headers: { 'content-type': 'application/json', 'sec-fetch-mode': 'no-cors' },
    clientIp: '10.9.3.2'
  });
  assert.equal(noCorsProbe.status, 403);
  assert.equal(noCorsProbe.body.code, 'CROSS_SITE_FORBIDDEN');

  const badRefererProbe = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload()),
    headers: {
      'content-type': 'application/json',
      host: 'www.smartsprosolutions.com',
      referer: 'https://evil-csrf.example/attack.html'
    },
    clientIp: '10.9.3.2'
  });
  assert.equal(badRefererProbe.status, 403);
  assert.equal(badRefererProbe.body.code, 'ORIGIN_MISMATCH');

  // 10. Legitimate secondary email mention in notes succeeds, and no-op updateToken replay is rejected (400 NO_CHANGES_DETECTED)
  const legitWithCcNote = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: {
          email: 'owner.assistant@example.com',
          phone: '(318) 555-0132',
          notes: 'Please coordinate schedule with assistant@example.com if needed.'
        }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.4.1'
  });
  assert.equal(legitWithCcNote.status, 200);
  const emailCountBeforeNoOp = sentEmails.length;

  const noOpEdit = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...makePayload({
        customer: {
          email: 'owner.assistant@example.com',
          phone: '(318) 555-0132',
          notes: 'Please coordinate schedule with assistant@example.com if needed.'
        }
      }),
      updateToken: legitWithCcNote.body.updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.4.1'
  });
  assert.equal(noOpEdit.status, 400);
  assert.equal(noOpEdit.body.code, 'NO_CHANGES_DETECTED');
  assert.equal(sentEmails.length, emailCountBeforeNoOp);

  // 11. +tag sub-addressing across rotating IPs hits canonical per-contact rate limit (rateLimitMax = 2 -> 3rd blocked with 429)
  const tag1 = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: { email: 'target+1@example.com', phone: '(318) 555-0151' },
        appointment: { preferredDate: '2026-11-24', preferredWindow: '08:00-11:00' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.5.1'
  });
  assert.equal(tag1.status, 200);

  const tag2 = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: { email: 'target+2@example.com', phone: '(318) 555-0152' },
        appointment: { preferredDate: '2026-11-24', preferredWindow: '11:00-14:00' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.5.2'
  });
  assert.equal(tag2.status, 200);

  const tag3Blocked = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: { email: 'target+3@example.com', phone: '(318) 555-0153' },
        appointment: { preferredDate: '2026-11-24', preferredWindow: '14:00-16:30' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.5.3'
  });
  assert.equal(tag3Blocked.status, 429);
  assert.ok(Number(tag3Blocked.headers['Retry-After']) > 0);

  // 12. Rotating emails & IPs while reusing the same phone number hits per-phone rate limit (rateLimitMax = 2 -> 3rd blocked with 429)
  const ph1 = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: { email: 'rot1@example.com', phone: '(318) 555-0169' },
        appointment: { preferredDate: '2026-11-25', preferredWindow: '08:00-11:00' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.6.1'
  });
  assert.equal(ph1.status, 200);

  const ph2 = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: { email: 'rot2@example.com', phone: '1-318-555-0169' },
        appointment: { preferredDate: '2026-11-25', preferredWindow: '11:00-14:00' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.6.2'
  });
  assert.equal(ph2.status, 200);

  const ph3Blocked = await service.processEstimateRequest({
    rawBody: JSON.stringify(
      makePayload({
        customer: { email: 'rot3@example.com', phone: '318.555.0169' },
        appointment: { preferredDate: '2026-11-25', preferredWindow: '14:00-16:30' }
      })
    ),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.9.6.3'
  });
  assert.equal(ph3Blocked.status, 429);
  assert.ok(Number(ph3Blocked.headers['Retry-After']) > 0);

  // 13. /api/finish-early page includes no-referrer meta, rejects oversized tokens, and throttles invalid token floods
  const oversizedPage = service.renderFinishEarlyPage('A'.repeat(3000), { clientIp: '10.9.7.1' });
  assert.equal(oversizedPage.status, 400);
  assert.match(oversizedPage.html, /<meta name="referrer" content="no-referrer">/);

  let throttledPage = null;
  for (let i = 0; i < 20; i++) {
    throttledPage = service.renderFinishEarlyPage('bad.token', { clientIp: '10.9.7.2' });
  }
  assert.equal(throttledPage.status, 429);
  assert.ok(Number(throttledPage.headers['Retry-After']) > 0);

  // 14. Calendar availability rate limit & 15s Apps Script doGet sync cache deduplication
  assert.equal(service.checkCalendarAvailabilityRateLimit('10.9.8.1', 2).allowed, true);
  assert.equal(service.checkCalendarAvailabilityRateLimit('10.9.8.1', 2).allowed, true);
  const availBlocked = service.checkCalendarAvailabilityRateLimit('10.9.8.1', 2);
  assert.equal(availBlocked.allowed, false);
  assert.ok(availBlocked.retryAfterSeconds > 0);

  const origFetch = globalThis.fetch;
  let gcalGetHits = 0;
  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-cache-dedup/exec';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://script.google.com/') && (init.method || 'GET').toUpperCase() === 'GET') {
      gcalGetHits += 1;
      return new Response(JSON.stringify({ ok: true, busyIntervals: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return origFetch(url, init);
  };
  try {
    const cachedSyncService = createIntakeService({
      nowFn: () => new Date(nowMs)
    });
    await Promise.all([
      cachedSyncService.getCalendarAvailabilityAsync(),
      cachedSyncService.getCalendarAvailabilityAsync(),
      cachedSyncService.getCalendarAvailabilityAsync()
    ]);
    assert.equal(gcalGetHits, 1);
    nowMs += 16 * 1000; // Advance past 15s cache TTL
    await cachedSyncService.getCalendarAvailabilityAsync();
    assert.equal(gcalGetHits, 2);
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    globalThis.fetch = origFetch;
  }
});

test('sq-ft parallel add-on scaling, same-day 2-hr Central Time cutoff, live clock metadata, flexible window policy, and verified-owner Finish-Early burst & custom end-time editing work end-to-end', async () => {
  // 1. Verify sq-ft scaling formula for Interior Windows ($35 base) & Pet Detailing ($35 base)
  assert.equal(getSqftScaleFactor(800), 1);
  assert.equal(getSqftScaleFactor(1000), 1);
  assert.equal(getSqftScaleFactor(1800), 1.4);
  assert.equal(getSqftScaleFactor(3000), 2);
  assert.equal(getSqftScaleFactor(5000), 3);
  assert.equal(calculateSqftScaledAddonPrice(35, 1000), 35);
  assert.equal(calculateSqftScaledAddonPrice(35, 1500), 44);
  assert.equal(calculateSqftScaledAddonPrice(35, 1800), 49);
  assert.equal(calculateSqftScaledAddonPrice(35, 2000), 53);
  assert.equal(calculateSqftScaledAddonPrice(35, 3000), 70);
  assert.equal(calculateSqftScaledAddonPrice(35, 5000), 105);

  const mansionQuote = calculateAuthoritativeQuote({
    serviceCategory: 'residential',
    serviceType: 'standard',
    propertyType: '',
    scopeMode: 'full',
    bedrooms: 5,
    fullBaths: 4,
    halfBaths: 1,
    sqft: 5000,
    additionalInfo: { hasPets: 'yes', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
    frequency: 'weekly',
    addons: { fridge: 0, fridgeDouble: 0, oven: 0, windows: 1, pets: 1 }
  });
  assert.equal(mansionQuote.sqftScale, 3);
  assert.equal(mansionQuote.windowsUnitPrice, 105);
  assert.equal(mansionQuote.petsUnitPrice, 105);
  assert.equal(mansionQuote.addonsTotal, 210);

  // 2. Verify Laundry, Organizing per Area, and Specific Areas Add-On are completely absent from public HTML
  const indexHtml = await read('index.html');
  assert.doesNotMatch(indexHtml, /addon-item-laundry|btn-laundry-plus|Laundry Load/i);
  assert.doesNotMatch(indexHtml, /addon-item-organizing|btn-organizing-plus|Organizing per Area/i);
  assert.doesNotMatch(indexHtml, /step5-specific-areas-block|btn-scope-specific|scope-panel-specific|Specific Areas Add-On|Priority Focus Level/i);
  assert.match(indexHtml, /Interior Windows/);
  assert.match(indexHtml, /flexible workload windows/i);

  // 3. Same-day 2-hour Central Time cutoff & live server clock metadata
  // Wednesday Nov 4, 2026 at 9:30 AM CST = 15:30:00Z
  // Windows: 08:00-11:00 (passed), 11:00-14:00 (only 1.5h ahead -> CUTOFF_PASSED), 14:00-16:30 (4.5h ahead -> AVAILABLE)
  let clock = new Date('2026-11-04T15:30:00Z');
  const sentEmails = [];
  const calendarActions = [];
  const service = createIntakeService({
    nowFn: () => clock,
    includeBaselineSchedule: false,
    rateLimitMax: 5,
    finishEarlySecret: 'live-clock-and-owner-burst-secret-32-chars',
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-double' };
    },
    calendarActionTransport: async (payload) => {
      calendarActions.push(payload);
      return { delivered: true, provider: 'test-double' };
    }
  });

  const avail = service.getCalendarAvailability();
  assert.equal(avail.sameDayLeadMinutes, 120);
  assert.equal(avail.serverNowMinutes, 570); // 9:30 AM CST
  assert.match(avail.serverTimeFormatted, /9:30 AM/);
  assert.match(avail.windowPolicy, /flexible workload windows/i);

  const todayEntry = avail.availableDates.find(d => d.date === '2026-11-04');
  assert.ok(todayEntry);
  assert.equal(todayEntry.slots.find(s => s.slotId === '08:00-11:00').status, 'CUTOFF_PASSED');
  assert.equal(todayEntry.slots.find(s => s.slotId === '11:00-14:00').status, 'CUTOFF_PASSED');
  assert.equal(todayEntry.slots.find(s => s.slotId === '14:00-16:30').status, 'AVAILABLE');

  const baseSameDayPayload = (preferredWindow) => ({
    customer: {
      firstName: 'Elena',
      lastName: 'Vance',
      phone: '(318) 555-0181',
      email: 'elena.vance@example.com',
      notes: ''
    },
    appointment: {
      preferredDate: '2026-11-04',
      preferredWindow
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 1800,
      additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, windows: 1, pets: 0 }
    },
    companyWebsite: ''
  });

  // Same-day slot within 2 hours (11:00 AM at 9:30 AM) is rejected with 400 SAME_DAY_CUTOFF
  const tooSoonRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(baseSameDayPayload('11:00-14:00')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.10.0.1'
  });
  assert.equal(tooSoonRes.status, 400);
  assert.equal(tooSoonRes.body.code, 'SAME_DAY_CUTOFF');

  // Same-day slot > 2 hours ahead (2:00 PM at 9:30 AM) succeeds!
  const sameDayOk = await service.processEstimateRequest({
    rawBody: JSON.stringify(baseSameDayPayload('14:00-16:30')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.10.0.2'
  });
  assert.equal(sameDayOk.status, 200);
  assert.equal(sameDayOk.body.appointment.preferredDate, '2026-11-04');
  assert.equal(sameDayOk.body.appointment.preferredWindow, '14:00-16:30');

  // 4. Verified-owner Finish-Early burst (10 rapid edits must NOT hit 429) + Custom 15-min end-time selector
  const finishToken = new URL(sentEmails[sentEmails.length - 1].emailPackage.finishEarlyUrl).searchParams.get('token');
  const getPage = service.renderFinishEarlyPage(finishToken, { clientIp: '10.10.0.9' });
  assert.equal(getPage.status, 200);
  assert.match(getPage.html, /id="finish-early-custom-time"/);
  assert.match(getPage.html, /id="btn-finish-custom"/);

  // Invalid customEndMinutes (not 15-min step or out of bounds) returns 400 INVALID_CUSTOM_END_TIME
  const badCustomMin = await service.processFinishEarlyRequest({
    method: 'POST',
    rawBody: JSON.stringify({ token: finishToken, mode: 'custom', customEndMinutes: 850 }), // 2:10 PM (not 15-min step)
    headers: { 'content-type': 'application/json' },
    clientIp: '10.10.0.9'
  });
  assert.equal(badCustomMin.status, 400);
  assert.equal(badCustomMin.body.code, 'INVALID_CUSTOM_END_TIME');

  // Run 10 rapid consecutive verified-owner Finish-Early custom end-time updates (old rate limit of 5 would have failed at #6!)
  // Each custom finish time records actualFinishMinutes and reserves the automatic 30-min heads-up buffer (capped at original end 990)
  const customTimes = [975, 960, 945, 930, 915, 900, 885, 870, 960, 930]; // 4:15 PM down to 2:30 PM, then back
  for (const minutes of customTimes) {
    const customRes = await service.processFinishEarlyRequest({
      method: 'POST',
      rawBody: JSON.stringify({ token: finishToken, mode: 'custom', customEndMinutes: minutes }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.10.0.9'
    });
    assert.equal(customRes.status, 200, `Expected 200 for verified owner custom finish edit at ${minutes}`);
    assert.equal(customRes.body.success, true);
    assert.equal(customRes.body.actualFinishMinutes, minutes);
    assert.equal(customRes.body.earlyEndMinutes, Math.min(990, minutes + 30));
  }
  assert.equal(calendarActions.length, 10);
  assert.equal(calendarActions[calendarActions.length - 1].actualFinishMinutes, 930);
  assert.equal(calendarActions[calendarActions.length - 1].earlyEndMinutes, 960);

  // Unverified/tampered Finish-Early POST flood still gets strictly blocked after 10 bad attempts
  let badFloodRes = null;
  for (let i = 0; i < 12; i++) {
    badFloodRes = await service.processFinishEarlyRequest({
      method: 'POST',
      rawBody: JSON.stringify({ token: 'tampered.invalid.token', mode: 'now' }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.10.0.99'
    });
  }
  assert.equal(badFloodRes.status, 429);
  assert.ok(Number(badFloodRes.headers['Retry-After']) > 0);
});

test('18. Finish-Early 30-minute heads-up buffer (10:24 AM -> 11:00 AM unlock & dynamic 3-hr early slot) + all-times policy copy', async () => {
  // 1. Verify index.html policy applies unambiguously to ALL scheduled time blocks (not just 8am-11am)
  const html = await readFile(resolve(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /such as 8:00 AM\s*[–-]\s*11:00 AM/i);
  assert.match(html, /All scheduled appointment time blocks \(morning, midday, afternoon, and overnight\) are flexible workload windows/i);

  // 2. Scenario A: Exact 10:24 AM CST example on an 8:00 AM - 11:00 AM job
  const sentEmails = [];
  let activeNow = new Date('2026-11-09T14:00:00Z'); // Monday 8:00 AM CST (book Tuesday 2026-11-10 morning)
  const service = createIntakeService({
    nowFn: () => activeNow,
    includeBaselineSchedule: false,
    finishEarlySecret: 'test-buffer-30-secret-key-32-chars-minimum',
    mailTransport: async (emailPackage) => {
      sentEmails.push(emailPackage);
      return { delivered: true, provider: 'test-double' };
    },
    calendarActionTransport: async () => ({ delivered: true, provider: 'test-double' })
  });

  const makeReq = (email, preferredDate, preferredWindow) => ({
    customer: { firstName: 'Casey', lastName: 'Brooks', phone: '(318) 555-0144', email, notes: '' },
    appointment: { preferredDate, preferredWindow },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 1800,
      additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, windows: 0, pets: 0 }
    },
    companyWebsite: ''
  });

  const bookMorning = await service.processEstimateRequest({
    rawBody: JSON.stringify(makeReq('morning.client@example.com', '2026-11-10', '08:00-11:00')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.1'
  });
  assert.equal(bookMorning.status, 200);
  const token = new URL(sentEmails[0].finishEarlyUrl).searchParams.get('token');

  // Advance to Tuesday 2026-11-10 at 10:24 AM CST (16:24Z)
  // Before Finish-Early, 11:00 AM - 2:00 PM is CUTOFF_PASSED because 10:24 AM is within the cold 2-hr notice window.
  activeNow = new Date('2026-11-10T16:24:00Z');
  const beforeAvail = service.getCalendarAvailability();
  const tueBefore = beforeAvail.availableDates.find(d => d.date === '2026-11-10');
  assert.equal(tueBefore.slots.find(s => s.slotId === '11:00-14:00').status, 'CUTOFF_PASSED');

  // Owner clicks Finish Early Now at 10:24 AM -> +30 min buffer = 10:54 AM -> clean 11:00 AM next open start!
  const fe1024 = await service.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token, mode: 'now' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.2'
  });
  assert.equal(fe1024.status, 200);
  assert.equal(fe1024.body.actualFinishLabel, '10:24 AM');
  assert.equal(fe1024.body.bufferMinutes, 30);
  assert.equal(fe1024.body.nextBookableStartLabel, '11:00 AM');
  assert.ok(fe1024.body.openWindowsNow.includes('11:00 AM – 2:00 PM'));

  // Calendar immediately unlocks 11:00 AM - 2:00 PM as AVAILABLE with isEarlyOpening: true
  const afterAvail = service.getCalendarAvailability();
  const tueAfter = afterAvail.availableDates.find(d => d.date === '2026-11-10');
  const unlockedMidday = tueAfter.slots.find(s => s.slotId === '11:00-14:00');
  assert.equal(unlockedMidday.status, 'AVAILABLE');
  assert.equal(unlockedMidday.isEarlyOpening, true);

  // At 10:35 AM CST (16:35Z — only 25 min before 11:00 AM), the 30-min heads-up buffer blocks booking 11:00 AM!
  activeNow = new Date('2026-11-10T16:35:00Z');
  const insideBufferRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makeReq('too.late@example.com', '2026-11-10', '11:00-14:00')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.3'
  });
  assert.equal(insideBufferRes.status, 400);
  assert.equal(insideBufferRes.body.code, 'SAME_DAY_CUTOFF');

  // At 10:26 AM CST (16:26Z — 34 min before 11:00 AM), a new customer CAN book 11:00 AM - 2:00 PM!
  activeNow = new Date('2026-11-10T16:26:00Z');
  const withinOpenRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makeReq('fast.booker@example.com', '2026-11-10', '11:00-14:00')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.4'
  });
  assert.equal(withinOpenRes.status, 200);
  assert.equal(withinOpenRes.body.appointment.preferredWindow, '11:00-14:00');

  // 3. Scenario B: Earlier Finish-Early (9:24 AM CST -> +30 min = 9:54 AM -> clean 10:00 AM - 1:00 PM dynamic 3-hr slot)
  activeNow = new Date('2026-11-10T14:00:00Z');
  const bookWed = await service.processEstimateRequest({
    rawBody: JSON.stringify(makeReq('wed.morning@example.com', '2026-11-11', '08:00-11:00')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.5'
  });
  assert.equal(bookWed.status, 200);
  const wedToken = new URL(sentEmails[sentEmails.length - 1].finishEarlyUrl).searchParams.get('token');

  activeNow = new Date('2026-11-11T15:24:00Z'); // Wednesday 9:24 AM CST
  const fe924 = await service.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token: wedToken, mode: 'now' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.6'
  });
  assert.equal(fe924.status, 200);
  assert.equal(fe924.body.actualFinishLabel, '9:24 AM');
  assert.equal(fe924.body.nextBookableStartLabel, '10:00 AM');
  assert.ok(fe924.body.openWindowsNow.includes('10:00 AM – 1:00 PM'));

  const wedAvail = service.getCalendarAvailability().availableDates.find(d => d.date === '2026-11-11');
  const dynamicSlot = wedAvail.slots.find(s => s.slotId === '10:00-13:00');
  assert.ok(dynamicSlot, 'Dynamic 3-hour early-opening slot 10:00-13:00 must appear');
  assert.equal(dynamicSlot.status, 'AVAILABLE');
  assert.equal(dynamicSlot.isEarlyOpening, true);

  // Forged arbitrary window is STILL rejected with 400 INVALID_ARRIVAL_WINDOW
  const forgedWin = await service.processEstimateRequest({
    rawBody: JSON.stringify(makeReq('forged@example.com', '2026-11-11', '09:30-12:30')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.7'
  });
  assert.equal(forgedWin.status, 400);
  assert.equal(forgedWin.body.code, 'INVALID_ARRIVAL_WINDOW');

  // Booking the real dynamic 10:00-13:00 early opening succeeds and immediately blocks overlapping 11:00-14:00!
  const bookDynamic = await service.processEstimateRequest({
    rawBody: JSON.stringify(makeReq('early.bird@example.com', '2026-11-11', '10:00-13:00')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.20.0.8'
  });
  assert.equal(bookDynamic.status, 200);
  assert.equal(bookDynamic.body.appointment.preferredWindow, '10:00-13:00');
  const wedAfterBook = service.getCalendarAvailability().availableDates.find(d => d.date === '2026-11-11');
  assert.equal(wedAfterBook.slots.find(s => s.slotId === '11:00-14:00').status, 'BOOKED');
});

test('19. Direct Google Calendar links, cached-browser 24-hr edit cutoff & single-day vs. cancel-entire-series Finish-Early isolation', async () => {
  const sentEmails = [];
  const calendarActions = [];
  // Start Monday 2026-11-09 at 9:00 AM CST (15:00Z)
  let activeNow = new Date('2026-11-09T15:00:00Z');
  const service = createIntakeService({
    nowFn: () => activeNow,
    includeBaselineSchedule: false,
    finishEarlySecret: 'test-finish-early-secret-google-cal-and-series-32chars',
    mailTransport: async (payload) => {
      sentEmails.push(payload);
      return { delivered: true, provider: 'test-double' };
    },
    calendarActionTransport: async (payload) => {
      calendarActions.push(payload);
      return { delivered: true, provider: 'test-double' };
    }
  });

  // 1. Book a recurring WEEKLY appointment on Thu 2026-11-12 08:00-11:00
  const baseBody = {
    customer: { firstName: 'Taylor', lastName: 'Morgan', phone: '(318) 555-0188', email: 'taylor.morgan@example.com', notes: '' },
    appointment: { preferredDate: '2026-11-12', preferredWindow: '08:00-11:00' },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 1800,
      additionalInfo: { hasPets: 'no', lastCleaned: '1-3 Months ago', occupancy: 'Occupied, we live there', condition: 'Average, normal use' },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, windows: 0, pets: 0 }
    },
    companyWebsite: ''
  };

  const booked = await service.processEstimateRequest({
    rawBody: JSON.stringify(baseBody),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.1'
  });
  assert.equal(booked.status, 200);
  const updateToken = booked.body.updateToken;
  const refCode = booked.body.referenceCode;
  assert.ok(updateToken, 'Confirmed booking must return signed updateToken');

  // 2. Verify BOTH owner and customer automated dispatch emails include direct Google Calendar links
  const dispatched = sentEmails[sentEmails.length - 1];
  assert.equal(dispatched.ownerCalendarUrl, 'https://calendar.google.com/calendar/r/day/2026/11/12');
  assert.ok(dispatched.htmlBody.includes('https://calendar.google.com/calendar/r/day/2026/11/12'), 'Owner HTML email must include direct Google Calendar day link');
  assert.ok(dispatched.textBody.includes('https://calendar.google.com/calendar/r/day/2026/11/12'), 'Owner plain-text email must include direct Google Calendar day link');

  assert.ok(dispatched.customerCalendarUrl.startsWith('https://calendar.google.com/calendar/render?action=TEMPLATE&'), 'Customer Google Calendar URL must use Google Calendar template link');
  assert.ok(dispatched.customerCalendarUrl.includes('ctz=America%2FChicago'), 'Customer Google Calendar URL must pin America/Chicago timezone');
  assert.ok(dispatched.customerCalendarUrl.includes('recur=RRULE%3AFREQ%3DWEEKLY'), 'Recurring weekly booking must include RRULE in customer Google Calendar link');
  assert.ok(dispatched.customerCalendarUrl.includes(encodeURIComponent(refCode)), 'Customer Google Calendar URL must include Reference ID');
  assert.ok(dispatched.customerConfirmation.htmlBody.includes('https://calendar.google.com/calendar/render?action=TEMPLATE'), 'Customer HTML email must include Open in Google Calendar button');
  assert.ok(dispatched.customerConfirmation.textBody.includes(dispatched.customerCalendarUrl), 'Customer text email must include direct Google Calendar link');
  assert.equal(dispatched.customerCalendarUrl.includes('finish-early'), false, 'Customer Google Calendar link must never leak finish-early URL');
  assert.equal(dispatched.customerConfirmation.htmlBody.includes('/api/finish-early'), false, 'Customer HTML email must never leak finish-early URL');
  assert.equal(dispatched.customerConfirmation.textBody.includes('/api/finish-early'), false, 'Customer text email must never leak finish-early URL');

  // 3. Verify cached-browser 24-hour edit cutoff & anti-trickery rules:
  //    (a) Even BEFORE 24h cutoff, changing appointment date/window with cached updateToken is blocked
  const movedTimeAttempt = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...baseBody,
      appointment: { preferredDate: '2026-11-13', preferredWindow: '11:00-14:00' },
      updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.1'
  });
  assert.equal(movedTimeAttempt.status, 400);
  assert.equal(movedTimeAttempt.body.code, 'APPOINTMENT_TIME_LOCKED');

  //    (b) Advance clock to Wed 2026-11-11 9:00 AM CST (23 hours before Thu 8:00 AM appointment)
  //        A customer returning to a cached browser tab and submitting their saved updateToken MUST be rejected!
  activeNow = new Date('2026-11-11T15:00:00Z');
  const lateCachedEdit = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...baseBody,
      quote: { ...baseBody.quote, addons: { ...baseBody.quote.addons, oven: 1 } },
      updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.1'
  });
  assert.equal(lateCachedEdit.status, 400);
  assert.equal(lateCachedEdit.body.code, 'EDIT_WINDOW_CLOSED_24H');

  //    (c) Attempting to bypass the lock by stripping updateToken and re-submitting for the same slot is blocked (409)
  const unverifiedOverwrite = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...baseBody,
      quote: { ...baseBody.quote, addons: { ...baseBody.quote.addons, oven: 1 } }
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.2'
  });
  assert.equal(unverifiedOverwrite.status, 409);
  assert.equal(unverifiedOverwrite.body.code, 'SLOT_ALREADY_BOOKED');

  // 4. Verify Finish-Early page renders single-day clear button, separate Cancel Entire Series button, and Google Calendar link
  const finishEarlyToken = new URL(dispatched.finishEarlyUrl).searchParams.get('token');
  const fePage = service.renderFinishEarlyPage(finishEarlyToken);
  assert.equal(fePage.status, 200);
  const feHtml = fePage.html;
  assert.ok(feHtml.includes('id="btn-finish-release-all"'), 'Must render single-day Clear Slot Only button');
  assert.ok(feHtml.includes('id="btn-finish-cancel-series"'), 'Must render separate Cancel Entire Series button');
  assert.ok(feHtml.includes('data-finish-mode="cancel_series"'), 'Cancel Entire Series button must specify cancel_series mode');
  assert.ok(feHtml.includes('https://calendar.google.com/calendar/r/day/2026/11/12'), 'Finish-Early page must include direct Google Calendar link for that exact date');
  assert.equal(/\son[a-z]+\s*=/i.test(feHtml), false, 'Finish-Early page must have zero inline event handlers');
  assert.equal(/\sstyle\s*=/i.test(feHtml), false, 'Finish-Early page must have zero inline style attributes');

  // 5. Verify single-day Finish Early (Thu 2026-11-12 at 9:24 AM CST) shortens ONLY 2026-11-12;
  //    next week's Thu 2026-11-19 remains full-length BOOKED!
  activeNow = new Date('2026-11-12T15:24:00Z');
  const availBeforeFe = service.getCalendarAvailability();
  assert.equal(availBeforeFe.availableDates.find(d => d.date === '2026-11-19').slots.find(s => s.slotId === '08:00-11:00').status, 'BOOKED');

  const singleDayFe = await service.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token: finishEarlyToken, mode: 'now' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.3'
  });
  assert.equal(singleDayFe.status, 200);
  assert.equal(singleDayFe.body.cancelSeries, false);
  assert.equal(singleDayFe.body.releaseAll, false);
  assert.equal(calendarActions[calendarActions.length - 1].cancelSeries, false);
  assert.equal(calendarActions[calendarActions.length - 1].releaseAll, false);

  const availAfterSingleFe = service.getCalendarAvailability();
  const nextWeekAfterFe = availAfterSingleFe.availableDates.find(d => d.date === '2026-11-19');
  assert.equal(nextWeekAfterFe.slots.find(s => s.slotId === '08:00-11:00').status, 'BOOKED', 'Next week recurring slot must remain BOOKED after single-day Finish Early');
  assert.equal(nextWeekAfterFe.slots.find(s => s.slotId === '10:00-13:00'), undefined, 'Next week must NOT inherit today early-finish dynamic slot');

  // 6. Verify "Clear This Day's Slot Only" (mode: 'release_all') frees ONLY 2026-11-12 (cancelSeries: false)
  //    while leaving next week (2026-11-19) AND future weeks (2026-11-26) intact as BOOKED!
  activeNow = new Date('2026-11-11T15:00:00Z'); // Back to day before so 08:00-11:00 on 2026-11-12 would show AVAILABLE if cleared
  const clearOneDay = await service.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token: finishEarlyToken, mode: 'release_all' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.4'
  });
  assert.equal(clearOneDay.status, 200);
  assert.equal(clearOneDay.body.releaseAll, true);
  assert.equal(clearOneDay.body.cancelSeries, false);
  assert.equal(calendarActions[calendarActions.length - 1].releaseAll, true);
  assert.equal(calendarActions[calendarActions.length - 1].cancelSeries, false);

  const availAfterSingleClear = service.getCalendarAvailability();
  assert.equal(
    availAfterSingleClear.availableDates.find(d => d.date === '2026-11-12').slots.find(s => s.slotId === '08:00-11:00').status,
    'AVAILABLE',
    'Cleared date (2026-11-12) must become AVAILABLE'
  );
  assert.equal(
    availAfterSingleClear.availableDates.find(d => d.date === '2026-11-19').slots.find(s => s.slotId === '08:00-11:00').status,
    'BOOKED',
    'Next week (2026-11-19) must remain BOOKED after single-day clear'
  );
  assert.equal(
    availAfterSingleClear.availableDates.find(d => d.date === '2026-12-03').slots.find(s => s.slotId === '08:00-11:00').status,
    'BOOKED',
    'Future recurring date (2026-12-03) must remain BOOKED after single-day clear'
  );

  // 7. Verify explicit "Cancel Entire Series (All Future Dates)" (mode: 'cancel_series') cancels the whole series!
  const cancelEntireSeries = await service.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token: finishEarlyToken, mode: 'cancel_series' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.30.0.5'
  });
  assert.equal(cancelEntireSeries.status, 200);
  assert.equal(cancelEntireSeries.body.code, 'SERIES_CANCELED');
  assert.equal(cancelEntireSeries.body.releaseAll, true);
  assert.equal(cancelEntireSeries.body.cancelSeries, true);
  assert.equal(calendarActions[calendarActions.length - 1].cancelSeries, true);
  assert.equal(calendarActions[calendarActions.length - 1].releaseAll, true);

  const availAfterCancelSeries = service.getCalendarAvailability();
  assert.equal(
    availAfterCancelSeries.availableDates.find(d => d.date === '2026-11-12').slots.find(s => s.slotId === '08:00-11:00').status,
    'AVAILABLE'
  );
  assert.equal(
    availAfterCancelSeries.availableDates.find(d => d.date === '2026-11-19').slots.find(s => s.slotId === '08:00-11:00').status,
    'AVAILABLE',
    'Next week must become AVAILABLE after Cancel Entire Series'
  );
  assert.equal(
    availAfterCancelSeries.availableDates.find(d => d.date === '2026-12-03').slots.find(s => s.slotId === '08:00-11:00').status,
    'AVAILABLE',
    'Future recurring weeks must become AVAILABLE after Cancel Entire Series'
  );
});

test('20. Legacy Apps Script v5 wire protection, webhook rollback before local mutation, and recurring future-date single-day cancellation', async () => {
  const wirePayloads = [];
  let simulatedWebhookMode = 'legacy_v5'; // 'legacy_v5' | 'network_fail' | 'v10_ok'
  const origFetch = globalThis.fetch;
  let activeNow = new Date('2026-11-09T15:00:00Z'); // Monday 2026-11-09 9:00 AM CST

  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-v10-single-day-guard/exec';
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.startsWith('https://script.google.com/')) {
      if ((init.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ ok: true, scriptVersion: '2026-12-v10', busyIntervals: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      const parsedBody = JSON.parse(init.body);
      wirePayloads.push(parsedBody);
      if (parsedBody.action === 'createBooking') {
        return new Response(
          JSON.stringify({
            ok: true,
            scriptVersion: '2026-12-v10',
            ownerEmailSent: true,
            customerEmailSent: true,
            calendarSynced: true
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (parsedBody.action === 'finishEarly') {
        if (simulatedWebhookMode === 'network_fail') {
          return new Response('Upstream error', { status: 502, headers: { 'Content-Type': 'text/plain' } });
        }
        if (simulatedWebhookMode === 'legacy_v5') {
          // Legacy Dec 2 Version 5 returned { ok: true, updated: true } without scope/scriptVersion,
          // and previously wiped the entire series whenever wire `releaseAll === true`.
          return new Response(JSON.stringify({ ok: true, updated: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        const scope = parsedBody.cancelSeries
          ? 'series_canceled'
          : parsedBody.clearSingleDay
            ? 'single_day_cleared'
            : 'single_day_shortened';
        return new Response(
          JSON.stringify({ ok: true, updated: true, scope, scriptVersion: '2026-12-v10' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
    return origFetch(url, init);
  };

  try {
    const sentOwnerPackages = [];
    const service = createIntakeService({
      nowFn: () => activeNow,
      includeBaselineSchedule: false,
      finishEarlySecret: 'test-v10-single-day-guard-secret-32-chars-min',
      mailTransport: async (emailPackage) => {
        sentOwnerPackages.push(emailPackage);
        return { delivered: true, provider: 'test-double' };
      }
    });

    const bookRes = await service.processEstimateRequest({
      rawBody: JSON.stringify({
        customer: {
          firstName: 'Recurring',
          lastName: 'Client',
          phone: '(318) 555-0144',
          email: 'recurring.client@example.com',
          notes: 'Weekly recurring booking'
        },
        appointment: { preferredDate: '2026-11-12', preferredWindow: '08:00-11:00' },
        quote: {
          serviceCategory: 'residential',
          serviceType: 'standard',
          propertyType: '',
          scopeMode: 'full',
          bedrooms: 3,
          fullBaths: 2,
          halfBaths: 0,
          extraLivingRooms: 0,
          sqft: 1800,
          additionalInfo: {
            hasPets: 'no',
            lastCleaned: '1-3 Months ago',
            occupancy: 'Occupied, we live there',
            condition: 'Average, normal use'
          },
          frequency: 'weekly',
          serviceDetails: '',
          addons: { fridge: 0, fridgeDouble: 0, oven: 0, dishes: 0, windows: 0, powerWashWindows: 0, pets: 0 }
        },
        companyWebsite: ''
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.40.0.1'
    });
    assert.equal(bookRes.status, 200);
    const feToken = new URL(sentOwnerPackages[0].finishEarlyUrl).searchParams.get('token');
    assert.ok(feToken);

    // 1. Finish-Early HTML renders recurring date selector with upcoming weekly dates and strict CSP (no inline styles)
    const page1 = service.renderFinishEarlyPage(feToken);
    assert.equal(page1.status, 200);
    assert.ok(page1.html.includes('id="finish-early-target-date"'));
    assert.ok(page1.html.includes('value="2026-11-12"'));
    assert.ok(page1.html.includes('value="2026-11-19"'));
    assert.ok(page1.html.includes('value="2026-11-26"'));
    assert.equal(/\sstyle\s*=/i.test(page1.html), false);

    // 2. Legacy v5 protection + rollback: wire payload MUST send releaseAll: false, clearSingleDay: true
    //    so legacy v5 can NEVER trigger deleteEventSeries(), AND server fails closed (502 OUTDATED_CALENDAR_SCRIPT)
    //    leaving local availability BOOKED (zero out-of-sync state drift).
    simulatedWebhookMode = 'legacy_v5';
    const legacyAttempt = await service.processFinishEarlyRequest({
      rawBody: JSON.stringify({ token: feToken, mode: 'release_all' }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.40.0.2'
    });
    assert.equal(legacyAttempt.status, 502);
    assert.equal(legacyAttempt.body.code, 'OUTDATED_CALENDAR_SCRIPT');
    const legacyWire = wirePayloads[wirePayloads.length - 1];
    assert.equal(legacyWire.releaseAll, false, 'Wire payload must NEVER send releaseAll:true on single-day clear');
    assert.equal(legacyWire.clearSingleDay, true, 'Wire payload must send clearSingleDay:true');
    assert.equal(legacyWire.cancelSeries, false);

    const availAfterLegacyReject = service.getCalendarAvailability();
    assert.equal(
      availAfterLegacyReject.availableDates.find(d => d.date === '2026-11-12').slots.find(s => s.slotId === '08:00-11:00').status,
      'BOOKED',
      'Local slot must remain BOOKED when calendar webhook rejects or is outdated'
    );

    // 3. Network failure rollback (Finding B01): HTTP 502 from Apps Script leaves local hold untouched
    simulatedWebhookMode = 'network_fail';
    const failAttempt = await service.processFinishEarlyRequest({
      rawBody: JSON.stringify({ token: feToken, mode: 'release_all' }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.40.0.2'
    });
    assert.equal(failAttempt.status, 502);
    assert.equal(failAttempt.body.code, 'CALENDAR_SYNC_FAILED');
    assert.equal(
      service.getCalendarAvailability().availableDates.find(d => d.date === '2026-11-12').slots.find(s => s.slotId === '08:00-11:00').status,
      'BOOKED',
      'Local slot must remain BOOKED when calendar webhook fails'
    );

    // 4. Forged off-series targetDate is rejected (400 INVALID_TARGET_DATE)
    simulatedWebhookMode = 'v10_ok';
    const forgedDateAttempt = await service.processFinishEarlyRequest({
      rawBody: JSON.stringify({ token: feToken, mode: 'release_all', targetDate: '2026-11-13' }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.40.0.2'
    });
    assert.equal(forgedDateAttempt.status, 400);
    assert.equal(forgedDateAttempt.body.code, 'INVALID_TARGET_DATE');

    // 5. Clearing ONLY Week 2 (targetDate: 2026-11-19) frees 2026-11-19 while keeping Week 1 (2026-11-12) AND future week (2026-12-03) BOOKED
    const clearWeek2 = await service.processFinishEarlyRequest({
      rawBody: JSON.stringify({ token: feToken, mode: 'release_all', targetDate: '2026-11-19' }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.40.0.2'
    });
    assert.equal(clearWeek2.status, 200);
    assert.equal(clearWeek2.body.date, '2026-11-19');
    assert.equal(clearWeek2.body.clearSingleDay, true);
    assert.equal(clearWeek2.body.cancelSeries, false);
    const availAfterWeek2Clear = service.getCalendarAvailability();
    assert.equal(
      availAfterWeek2Clear.availableDates.find(d => d.date === '2026-11-12').slots.find(s => s.slotId === '08:00-11:00').status,
      'BOOKED',
      'Week 1 (2026-11-12) must remain BOOKED when Week 2 is cleared'
    );
    assert.equal(
      availAfterWeek2Clear.availableDates.find(d => d.date === '2026-11-19').slots.find(s => s.slotId === '08:00-11:00').status,
      'AVAILABLE',
      'Cleared Week 2 (2026-11-19) must become AVAILABLE'
    );
    assert.equal(
      availAfterWeek2Clear.availableDates.find(d => d.date === '2026-12-03').slots.find(s => s.slotId === '08:00-11:00').status,
      'BOOKED',
      'Future Thursday (2026-12-03) must remain BOOKED when Week 2 is cleared'
    );

    // 6. Three weeks later (Thu 2026-12-03), the same owner email link still works and defaults to 2026-12-03
    activeNow = new Date('2026-12-03T12:00:00Z'); // 6:00 AM CST on 2026-12-03 (outside 2-hr cold cutoff for 8:00 AM)
    const clearWeek4 = await service.processFinishEarlyRequest({
      rawBody: JSON.stringify({ token: feToken, mode: 'release_all' }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.40.0.2'
    });
    assert.equal(clearWeek4.status, 200);
    assert.equal(clearWeek4.body.date, '2026-12-03');
    assert.equal(clearWeek4.body.cancelSeries, false);
    const availOnDec3 = service.getCalendarAvailability();
    assert.equal(
      availOnDec3.availableDates.find(d => d.date === '2026-12-03').slots.find(s => s.slotId === '08:00-11:00').status,
      'AVAILABLE',
      'Cleared Dec 3 occurrence must become AVAILABLE'
    );
    assert.equal(
      availOnDec3.availableDates.find(d => d.date === '2026-12-10').slots.find(s => s.slotId === '08:00-11:00').status,
      'BOOKED',
      'Following week (2026-12-10) must still remain BOOKED'
    );
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    globalThis.fetch = origFetch;
  }
});

test('21. Canceled series or cleared day cannot be resurrected via open confirmation updateToken, and 2-hour edit session timeout holds', async () => {
  const SECRET = 'test-no-resurrect-canceled-series-secret-32chars';
  let activeNow = new Date('2026-11-09T15:00:00Z'); // Monday Nov 9, 9:00 AM CST
  const sentEmails = [];

  const baseReq = (email = 'customer.open.tab@example.com', date = '2026-11-12') => ({
    customer: {
      firstName: 'Open',
      lastName: 'Tab',
      phone: '(318) 555-0192',
      email,
      notes: ''
    },
    appointment: { preferredDate: date, preferredWindow: '08:00-11:00' },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      sqft: 1800,
      additionalInfo: {
        hasPets: 'no',
        lastCleaned: '1-3 Months ago',
        occupancy: 'Occupied, we live there',
        condition: 'Average, normal use'
      },
      frequency: 'weekly',
      addons: { fridge: 0, fridgeDouble: 0, oven: 0, windows: 0, pets: 0 }
    },
    companyWebsite: ''
  });

  // --- Part A: Same-instance cancellation tombstone blocks resurrection + 2-hour session timeout ---
  const localService = createIntakeService({
    nowFn: () => activeNow,
    includeBaselineSchedule: false,
    finishEarlySecret: SECRET,
    mailTransport: async (pkg) => {
      sentEmails.push(pkg);
      return { delivered: true, provider: 'test-double' };
    },
    calendarActionTransport: async () => ({ delivered: true, provider: 'test-double' })
  });

  const bookedA = await localService.processEstimateRequest({
    rawBody: JSON.stringify(baseReq()),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.50.0.1'
  });
  assert.equal(bookedA.status, 200);
  assert.ok(bookedA.body.editSessionExpiresAtMs > activeNow.getTime());
  const customerUpdateTokenA = bookedA.body.updateToken;
  const ownerFinishTokenA = new URL(sentEmails[0].finishEarlyUrl).searchParams.get('token');

  // Owner cancels the entire series while customer still has confirmation page open
  const cancelRes = await localService.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token: ownerFinishTokenA, mode: 'cancel_series' }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.50.0.2'
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.body.code, 'SERIES_CANCELED');

  const emailsBeforeResurrectAttempt = sentEmails.length;
  const resurrectAttempt = await localService.processEstimateRequest({
    rawBody: JSON.stringify({
      ...baseReq(),
      quote: { ...baseReq().quote, addons: { fridge: 1, fridgeDouble: 0, oven: 0, windows: 0, pets: 0 } },
      updateToken: customerUpdateTokenA
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.50.0.1'
  });
  assert.equal(resurrectAttempt.status, 409);
  assert.equal(resurrectAttempt.body.code, 'BOOKING_CANCELED');
  assert.equal(resurrectAttempt.body.fallbackMailtoUrl, undefined, 'Canceled booking must not return fallbackMailtoUrl');
  assert.equal(sentEmails.length, emailsBeforeResurrectAttempt, 'Zero owner/customer emails may send when canceled');
  assert.equal(
    localService.getCalendarAvailability().availableDates.find(d => d.date === '2026-11-12').slots.find(s => s.slotId === '08:00-11:00').status,
    'AVAILABLE',
    'Canceled slot must stay AVAILABLE and never be resurrected'
  );

  // Verify 2-hour post-confirmation edit session timeout on an active (non-canceled) booking >24h ahead
  const bookedTimeoutTest = await localService.processEstimateRequest({
    rawBody: JSON.stringify(baseReq('timeout.client@example.com', '2026-11-13')),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.50.0.3'
  });
  assert.equal(bookedTimeoutTest.status, 200);
  const timeoutUpdateToken = bookedTimeoutTest.body.updateToken;

  // Advance clock by 2 hours + 1 minute (still >72 hours before Friday Nov 13 appointment!)
  activeNow = new Date(activeNow.getTime() + 2 * 60 * 60 * 1000 + 60 * 1000);
  const expiredSessionEdit = await localService.processEstimateRequest({
    rawBody: JSON.stringify({
      ...baseReq('timeout.client@example.com', '2026-11-13'),
      quote: { ...baseReq().quote, addons: { fridge: 0, fridgeDouble: 0, oven: 1, windows: 0, pets: 0 } },
      updateToken: timeoutUpdateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.50.0.3'
  });
  assert.equal(expiredSessionEdit.status, 400);
  assert.equal(expiredSessionEdit.body.code, 'EDIT_SESSION_EXPIRED');

  // --- Part B: Stateless multi-instance Vercel check via live Google Calendar + Apps Script v11 ---
  activeNow = new Date('2026-11-09T15:00:00Z');
  const origFetch = globalThis.fetch;
  let remoteBusyList = [];
  let simulateRebookedByAnotherCustomer = false;
  let webhookPostCount = 0;

  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test-v11-no-resurrect/exec';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://script.google.com/')) {
      if ((init.method || 'GET').toUpperCase() === 'GET') {
        return new Response(
          JSON.stringify({ ok: true, scriptVersion: '2026-12-v11', busyIntervals: remoteBusyList }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      webhookPostCount += 1;
      const body = JSON.parse(init.body);
      if (body.action === 'createBooking' && body.isUpdated && simulateRebookedByAnotherCustomer) {
        // Customer B re-booked 08:00-11:00, so busyIntervals wasn't empty,
        // and Apps Script v11 detects Customer A's Reference ID was deleted!
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'BOOKING_CANCELED_OR_REMOVED',
            scriptVersion: '2026-12-v11',
            error: 'This appointment was canceled or removed from the schedule and can no longer be modified online.'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, scriptVersion: '2026-12-v11', ownerEmailSent: true, customerEmailSent: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(url, init);
  };

  try {
    // Instance 1 creates the booking; Customer A keeps confirmation tab open with `statelessToken`
    const instance1 = createIntakeService({
      nowFn: () => activeNow,
      includeBaselineSchedule: false,
      finishEarlySecret: SECRET
    });
    const createdOnInst1 = await instance1.processEstimateRequest({
      rawBody: JSON.stringify(baseReq('stateless.a@example.com', '2026-11-16')),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.50.0.8'
    });
    assert.equal(createdOnInst1.status, 200);
    const statelessToken = createdOnInst1.body.updateToken;

    // Owner cancels the series -> Google Calendar now has zero busyIntervals on 2026-11-16.
    // Customer A's edit lands on a brand-new cold Vercel Instance 2 (`localBookings` is empty!).
    remoteBusyList = [];
    const instance2 = createIntakeService({
      nowFn: () => activeNow,
      includeBaselineSchedule: false,
      finishEarlySecret: SECRET
    });
    const postsBeforeEmptyCheck = webhookPostCount;
    const coldResurrect1 = await instance2.processEstimateRequest({
      rawBody: JSON.stringify({
        ...baseReq('stateless.a@example.com', '2026-11-16'),
        quote: { ...baseReq().quote, addons: { fridge: 1, fridgeDouble: 0, oven: 0, windows: 0, pets: 0 } },
        updateToken: statelessToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.50.0.8'
    });
    assert.equal(coldResurrect1.status, 409);
    assert.equal(coldResurrect1.body.code, 'BOOKING_CANCELED');
    assert.equal(webhookPostCount, postsBeforeEmptyCheck, 'Pre-flight remote calendar check must block before POSTing emails');

    // Even if Customer B already booked 2026-11-16 08:00-11:00, Apps Script v11 rejects Customer A's deleted Ref ID
    remoteBusyList = [{ date: '2026-11-16', startMinutes: 480, endMinutes: 660 }];
    simulateRebookedByAnotherCustomer = true;
    const instance3 = createIntakeService({
      nowFn: () => activeNow,
      includeBaselineSchedule: false,
      finishEarlySecret: SECRET
    });
    const coldResurrect2 = await instance3.processEstimateRequest({
      rawBody: JSON.stringify({
        ...baseReq('stateless.a@example.com', '2026-11-16'),
        quote: { ...baseReq().quote, addons: { fridge: 1, fridgeDouble: 0, oven: 0, windows: 0, pets: 0 } },
        updateToken: statelessToken
      }),
      headers: { 'content-type': 'application/json' },
      clientIp: '10.50.0.8'
    });
    assert.equal(coldResurrect2.status, 409);
    assert.equal(coldResurrect2.body.code, 'BOOKING_CANCELED');
    assert.equal(coldResurrect2.body.fallbackMailtoUrl, undefined);
  } finally {
    delete process.env.EMAIL_WEBHOOK_URL;
    globalThis.fetch = origFetch;
  }
});

test('22. Website-scoped pen-test hardening: O(n) ReDoS-proof card scan, Unicode NFKC phishing/case-folding, spoofed IP rejection, smuggling header block, and /api no-store edge cache', async () => {
  const {
    canonicalizeEmailForRateLimit,
    containsPhishingOrUrlLinks,
    looksLikePaymentCard,
    readBoundedBody,
    resolveClientIp
  } = await import('../server/intake-service.mjs');

  // 1. ReDoS protection (#7): adversarial 2,500-char digit/space sequence completes in < 25ms (strictly O(n))
  const redosBomb = `${'1 '.repeat(1200)}1a`;
  const t0 = performance.now();
  assert.equal(looksLikePaymentCard(redosBomb), false);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 25, `Card scanner took ${elapsedMs.toFixed(2)}ms on ReDoS probe (must be < 25ms)`);
  assert.equal(looksLikePaymentCard('Card 4111 1111 1111 1111'), true);
  assert.equal(looksLikePaymentCard('Call (318) 564-4360 today'), false);

  // 2. Unicode NFKC & case-folding collisions (#20 "Unicode = SPOTIFY"):
  //    Kelvin sign \u212A ('K'), Turkish dotted I \u0130 ('İ'), and fullwidth chars collapse cleanly
  assert.equal(canonicalizeEmailForRateLimit('\u212Aevin+spam@Ｇmail.com'), 'kevin@gmail.com');
  assert.equal(canonicalizeEmailForRateLimit('\u0130nfo.team@googlemail.com'), 'infoteam@gmail.com');
  assert.equal(containsPhishingOrUrlLinks('Check out ｈｔｔｐｓ：／／ｅｖｉｌ．ｃｏｍ right now'), true);
  assert.equal(containsPhishingOrUrlLinks('Visit ｗｗｗ．ｓｐａｍ．ｃｏｍ'), true);
  assert.equal(looksLikePaymentCard('Card: ４１１１-１１１１-１１１１-１１１１'), true);
  assert.equal(looksLikePaymentCard('ＳＳＮ: １２３-４５-６７８９'), true);

  // 3. Spoofed IP header defense (#11): direct public socket outside Vercel ignores spoofed headers
  const prevVercelEnv = process.env.VERCEL;
  delete process.env.VERCEL;
  try {
    assert.equal(
      resolveClientIp({
        headers: {
          'x-vercel-forwarded-for': '1.2.3.4',
          'x-real-ip': '1.2.3.5',
          'x-forwarded-for': '1.2.3.6'
        },
        socket: { remoteAddress: '203.0.113.55' }
      }),
      '203.0.113.55'
    );
    // IPv4-mapped IPv6 canonicalizes to IPv4 so rate-limit buckets cannot be split
    assert.equal(
      resolveClientIp({
        headers: {},
        socket: { remoteAddress: '::ffff:203.0.113.55' }
      }),
      '203.0.113.55'
    );
    // Malformed / oversized garbage headers behind local proxy are rejected cleanly
    assert.equal(
      resolveClientIp({
        headers: { 'x-real-ip': 'spoofed-non-ip-payload'.repeat(20) },
        socket: { remoteAddress: '127.0.0.1' }
      }),
      '127.0.0.1'
    );
  } finally {
    if (prevVercelEnv !== undefined) process.env.VERCEL = prevVercelEnv;
  }

  // 4. Request smuggling header conflict defense (#9): conflicting Content-Length + Transfer-Encoding or duplicate CL rejected
  const smuggledClTe = await readBoundedBody({
    headers: { 'content-length': '42', 'transfer-encoding': 'chunked' },
    body: '{"ok":true}'
  });
  assert.equal(smuggledClTe, '');
  const smuggledDupCl = await readBoundedBody({
    headers: { 'content-length': '42, 42' },
    body: '{"ok":true}'
  });
  assert.equal(smuggledDupCl, '');

  // 5. Edge cache poisoning prevention (#10): vercel.json explicitly forces no-store on /api/(.*)
  const apiHeaderRule = deployment.headers.find((rule) => rule.source === '/api/(.*)');
  assert.ok(apiHeaderRule, 'vercel.json must define an explicit /api/(.*) header rule');
  const apiHeaderMap = Object.fromEntries(apiHeaderRule.headers.map((h) => [h.key, h.value]));
  assert.equal(apiHeaderMap['Cache-Control'], 'no-store');
  assert.equal(apiHeaderMap['CDN-Cache-Control'], 'no-store');
});

test('Dishes Yes/No flat $30 toggle, customer self-cancellation (>24h one-time + single upcoming recurring skip), strict token isolation, and fail-closed calendar sync', async () => {
  let fakeNowMs = new Date('2026-11-01T14:00:00Z').getTime(); // Sun Nov 1, 2026 08:00 AM CST
  const sentEmails = [];
  const calendarActions = [];
  let failNextCancelWebhook = false;
  let outdatedNextCancelWebhook = false;

  const service = createIntakeService({
    ownerEmail: 'smartsprosolutions@gmail.com',
    finishEarlySecret: 'test-cancel-secret-0123456789abcdef',
    publicSiteUrl: 'https://www.smartsprosolutions.com',
    includeBaselineSchedule: false,
    nowFn: () => new Date(fakeNowMs),
    emailMxLookup: async () => [{ exchange: 'mx.example.com', priority: 10 }],
    mailTransport: async (emailPackage, record, referenceCode) => {
      sentEmails.push({ emailPackage, record, referenceCode });
      return { delivered: true, provider: 'test-webhook' };
    },
    calendarActionTransport: async (payload) => {
      calendarActions.push(payload);
      if (failNextCancelWebhook) {
        failNextCancelWebhook = false;
        throw new Error('Simulated Apps Script outage');
      }
      if (outdatedNextCancelWebhook) {
        outdatedNextCancelWebhook = false;
        throw new Error('Calendar webhook returned outdated deployment (pre-v12). Use Manage deployments.');
      }
      return {
        delivered: true,
        updated: true,
        scope: 'customer_single_day_canceled',
        ownerEmailSent: true,
        customerEmailSent: true
      };
    }
  });

  const makePayload = ({ firstName, email, phone, date, windowId, frequency, dishes }) => ({
    customer: {
      firstName,
      lastName: 'Holloway',
      phone,
      email,
      notes: 'Front porch key mat.'
    },
    appointment: {
      preferredDate: date,
      preferredWindow: windowId
    },
    quote: {
      serviceCategory: 'residential',
      serviceType: 'standard',
      propertyType: '',
      scopeMode: 'full',
      serviceDetails: '',
      bedrooms: 3,
      fullBaths: 2,
      halfBaths: 0,
      extraLivingRooms: 0,
      sqft: 2000,
      additionalInfo: {
        hasPets: 'no',
        lastCleaned: '1-3 Months ago',
        occupancy: 'Occupied, we live there',
        condition: 'Average, normal use'
      },
      frequency,
      addons: {
        fridge: 0,
        fridgeDouble: 0,
        oven: 0,
        dishes,
        windows: 0,
        powerWashWindows: 0,
        pets: 0
      }
    },
    companyWebsite: ''
  });

  // 1. Dishes rejects numeric values > 1 (400 INVALID_ADDON_COUNTS)
  const invalidDishesRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({
      firstName: 'Dana',
      email: 'dana@example.com',
      phone: '(318) 555-0141',
      date: '2026-11-05',
      windowId: '08:00-11:00',
      frequency: 'onetime',
      dishes: 2
    })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.23.1'
  });
  assert.equal(invalidDishesRes.status, 400);
  assert.equal(invalidDishesRes.body.code, 'INVALID_ADDON_COUNTS');

  // 2. Book a One-Time appointment without Dishes, then add Dishes via edit and verify flat +$30 diff (zero numeric count)
  const oneTimeBookRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({
      firstName: 'Elena',
      email: 'elena@example.com',
      phone: '(318) 555-0142',
      date: '2026-11-05', // Thu Nov 5, 2026 08:00 AM CST (4 days out)
      windowId: '08:00-11:00',
      frequency: 'onetime',
      dishes: 0
    })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.23.2'
  });
  assert.equal(oneTimeBookRes.status, 200);
  assert.equal(oneTimeBookRes.body.verifiedEstimate.grandTotal, 325);
  assert.ok(oneTimeBookRes.body.cancelToken, 'Booking response must include signed cancelToken');

  const initialCustomerEmail = sentEmails[sentEmails.length - 1].emailPackage.customerConfirmation;
  const initialOwnerEmail = sentEmails[sentEmails.length - 1].emailPackage;
  assert.match(initialCustomerEmail.htmlBody, /https:\/\/www\.smartsprosolutions\.com\/api\/cancel-appointment\?token=/);
  assert.match(initialCustomerEmail.textBody, /https:\/\/www\.smartsprosolutions\.com\/api\/cancel-appointment\?token=/);
  assert.doesNotMatch(initialCustomerEmail.htmlBody, /\/api\/finish-early/i, 'Customer email must NEVER contain finish-early link');
  assert.doesNotMatch(initialCustomerEmail.textBody, /\/api\/finish-early/i, 'Customer text email must NEVER contain finish-early link');

  const addDishesEditRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...makePayload({
        firstName: 'Elena',
        email: 'elena@example.com',
        phone: '(318) 555-0142',
        date: '2026-11-05',
        windowId: '08:00-11:00',
        frequency: 'onetime',
        dishes: 1
      }),
      updateToken: oneTimeBookRes.body.updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.23.2'
  });
  assert.equal(addDishesEditRes.status, 200);
  assert.equal(addDishesEditRes.body.verifiedEstimate.addonsTotal, 30);
  assert.equal(addDishesEditRes.body.verifiedEstimate.grandTotal, 355);
  const dishesEditEmail = sentEmails[sentEmails.length - 1].emailPackage;
  assert.match(dishesEditEmail.htmlBody, /Added Dishes \(\+\$30\.00\)/);
  assert.match(dishesEditEmail.customerConfirmation.htmlBody, /Dishes \(\$30\)/);
  assert.doesNotMatch(dishesEditEmail.customerConfirmation.htmlBody, /\b1x\s+Dishes\b/i);

  // 3. Strict Token Domain Separation across cancelToken, updateToken, and finishEarlyToken
  const finishEarlyMatch = initialOwnerEmail.textBody.match(/\/api\/finish-early\?token=([A-Za-z0-9_.-]+)/);
  assert.ok(finishEarlyMatch, 'Owner email should contain finish-early token');
  const finishEarlyToken = finishEarlyMatch[1];

  const updateTokenOnCancel = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.updateToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(updateTokenOnCancel.status, 400);
  assert.equal(updateTokenOnCancel.body.code, 'INVALID_TOKEN_TYPE');

  const finishTokenOnCancel = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: finishEarlyToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(finishTokenOnCancel.status, 400);
  assert.equal(finishTokenOnCancel.body.code, 'INVALID_TOKEN_TYPE');

  const cancelTokenOnFinishEarly = await service.processFinishEarlyRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.cancelToken, mode: 'now' }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(cancelTokenOnFinishEarly.status, 400);
  assert.equal(cancelTokenOnFinishEarly.body.code, 'INVALID_TOKEN_TYPE');

  const cancelTokenAsUpdate = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...makePayload({
        firstName: 'Elena',
        email: 'elena@example.com',
        phone: '(318) 555-0142',
        date: '2026-11-05',
        windowId: '08:00-11:00',
        frequency: 'onetime',
        dishes: 1
      }),
      updateToken: oneTimeBookRes.body.cancelToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.23.2'
  });
  assert.equal(cancelTokenAsUpdate.status, 400);
  assert.equal(cancelTokenAsUpdate.body.code, 'INVALID_UPDATE_TOKEN');

  // 4. GET /api/cancel-appointment renders strict-CSP zero-mutation page (>24h active button; <=24h red locked policy)
  const cancelPageOpen = service.renderCustomerCancelPage(oneTimeBookRes.body.cancelToken, { clientIp: '10.0.23.2' });
  assert.equal(cancelPageOpen.status, 200);
  assert.match(cancelPageOpen.html, /id="btn-customer-cancel"/);
  assert.match(cancelPageOpen.html, /assets\/js\/cancel-appointment\.js/);
  assert.doesNotMatch(cancelPageOpen.html, /<form\b/i);
  assert.equal(calendarActions.length, 0, 'GET must NEVER trigger calendar or email mutations');

  // Advance clock inside 24h window (Wed Nov 4, 2026 09:00 AM CST -> 23h before Thu Nov 5 08:00 AM CST)
  fakeNowMs = new Date('2026-11-04T15:00:00Z').getTime();
  const cancelPageLocked = service.renderCustomerCancelPage(oneTimeBookRes.body.cancelToken, { clientIp: '10.0.23.2' });
  assert.equal(cancelPageLocked.status, 200);
  assert.match(cancelPageLocked.html, /Online Cancellation Is Locked/i);
  assert.doesNotMatch(cancelPageLocked.html, /id="btn-customer-cancel"/);

  const cancelPostLocked = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(cancelPostLocked.status, 400);
  assert.equal(cancelPostLocked.body.code, 'CANCEL_WINDOW_CLOSED_24H');

  // Rewind clock back to >24h before appointment (Sun Nov 1, 2026 08:00 AM CST)
  fakeNowMs = new Date('2026-11-01T14:00:00Z').getTime();

  // 5. Fail-closed check: webhook error / outdated pre-v12 script returns 502 and leaves slot intact
  failNextCancelWebhook = true;
  const failedWebhookRes = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(failedWebhookRes.status, 502);
  assert.equal(failedWebhookRes.body.code, 'CALENDAR_SYNC_FAILED');

  outdatedNextCancelWebhook = true;
  const outdatedScriptRes = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(outdatedScriptRes.status, 502);
  assert.equal(outdatedScriptRes.body.code, 'OUTDATED_CALENDAR_SCRIPT');

  const slotStatus = (dateIso, slotId) => {
    const day = service.getCalendarAvailability().availableDates.find((d) => d.date === dateIso);
    assert.ok(day, `Expected date ${dateIso} in calendar availability`);
    const slot = day.slots.find((s) => s.slotId === slotId);
    assert.ok(slot, `Expected slot ${slotId} on ${dateIso}`);
    return slot.status;
  };
  assert.equal(slotStatus('2026-11-05', '08:00-11:00'), 'BOOKED', 'Failed cancel must leave slot booked');

  // 6. Successful One-Time Cancellation (>24h): single-day delete, owner+customer emails, slot re-opens, repeat cancel & edit blocked
  const cancelOneTimeOk = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(cancelOneTimeOk.status, 200);
  assert.equal(cancelOneTimeOk.body.success, true);
  assert.equal(cancelOneTimeOk.body.code, 'APPOINTMENT_CANCELED');
  assert.equal(cancelOneTimeOk.body.isRecurring, false);
  assert.equal(cancelOneTimeOk.body.date, '2026-11-05');

  const lastAction = calendarActions[calendarActions.length - 1];
  assert.equal(lastAction.action, 'customerCancel');
  assert.equal(lastAction.clearSingleDay, true);
  assert.equal(lastAction.cancelSeries, false);
  assert.equal(lastAction.date, '2026-11-05');
  assert.match(lastAction.ownerEmail.subject, /\[CUSTOMER CANCELED APPOINTMENT\]/);
  assert.match(lastAction.customerEmail.subject, /Appointment Canceled — Smarts Pro Solutions/);
  assert.doesNotMatch(lastAction.customerEmail.htmlBody, /\/api\/finish-early/i);

  assert.equal(slotStatus('2026-11-05', '08:00-11:00'), 'AVAILABLE', 'Canceled slot must reopen');

  const repeatCancelRes = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: oneTimeBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.2'
  });
  assert.equal(repeatCancelRes.status, 409);
  assert.equal(repeatCancelRes.body.code, 'ALREADY_CANCELED');

  const editAfterCancelRes = await service.processEstimateRequest({
    rawBody: JSON.stringify({
      ...makePayload({
        firstName: 'Elena',
        email: 'elena@example.com',
        phone: '(318) 555-0142',
        date: '2026-11-05',
        windowId: '08:00-11:00',
        frequency: 'onetime',
        dishes: 1
      }),
      updateToken: addDishesEditRes.body.updateToken
    }),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.23.2'
  });
  assert.equal(editAfterCancelRes.status, 409);
  assert.equal(editAfterCancelRes.body.code, 'BOOKING_CANCELED');

  // 7. Recurring (Weekly) Single-Visit Skip: deletes ONLY next upcoming date, preserves future weeks, blocks 2nd upcoming skip
  const recurringBookRes = await service.processEstimateRequest({
    rawBody: JSON.stringify(makePayload({
      firstName: 'Marcus',
      email: 'marcus@example.com',
      phone: '(318) 555-0149',
      date: '2026-11-06', // Fri Nov 6, 2026 (next week is Fri Nov 13, 2026)
      windowId: '11:00-14:00',
      frequency: 'weekly',
      dishes: 1
    })),
    headers: { 'content-type': 'application/json' },
    clientIp: '10.0.23.3'
  });
  assert.equal(recurringBookRes.status, 200);
  assert.ok(recurringBookRes.body.cancelToken);

  const recurringCancelPage = service.renderCustomerCancelPage(recurringBookRes.body.cancelToken, { clientIp: '10.0.23.3' });
  assert.equal(recurringCancelPage.status, 200);
  assert.match(recurringCancelPage.html, /Skip Your Next Single Visit\?/i);
  assert.match(recurringCancelPage.html, /keep all other future recurring visits scheduled automatically/i);

  const skipFirstVisitRes = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: recurringBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.3'
  });
  assert.equal(skipFirstVisitRes.status, 200);
  assert.equal(skipFirstVisitRes.body.success, true);
  assert.equal(skipFirstVisitRes.body.code, 'SINGLE_VISIT_SKIPPED');
  assert.equal(skipFirstVisitRes.body.isRecurring, true);
  assert.equal(skipFirstVisitRes.body.remainingSeriesIntact, true);
  assert.equal(skipFirstVisitRes.body.date, '2026-11-06');

  const recurringAction = calendarActions[calendarActions.length - 1];
  assert.equal(recurringAction.action, 'customerCancel');
  assert.equal(recurringAction.clearSingleDay, true);
  assert.equal(recurringAction.cancelSeries, false);
  assert.equal(recurringAction.date, '2026-11-06');
  assert.match(recurringAction.ownerEmail.subject, /\[CUSTOMER SKIPPED SINGLE VISIT\]/);
  assert.match(recurringAction.customerEmail.subject, /Single Visit Skipped — Smarts Pro Solutions/);

  // Nov 6 slot must reopen, while future weekly occurrence Nov 13 MUST remain booked
  assert.equal(slotStatus('2026-11-06', '11:00-14:00'), 'AVAILABLE', 'Skipped recurring date Nov 6 must reopen');
  assert.equal(slotStatus('2026-11-13', '11:00-14:00'), 'BOOKED', 'Future recurring date Nov 13 must stay booked');

  // Immediate 2nd skip attempt before Nov 6 passes must be blocked (409 SINGLE_SKIP_LIMIT_REACHED -> call to change multiple dates)
  const secondSkipTooEarly = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: recurringBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.3'
  });
  assert.equal(secondSkipTooEarly.status, 409);
  assert.equal(secondSkipTooEarly.body.code, 'SINGLE_SKIP_LIMIT_REACHED');

  // Once Nov 6 passes (Mon Nov 9, 2026), customer can skip the next single upcoming visit (Fri Nov 13, 2026) while Fri Nov 20 stays booked
  fakeNowMs = new Date('2026-11-09T15:00:00Z').getTime();
  const skipNextCycleRes = await service.processCustomerCancelRequest({
    rawBody: JSON.stringify({ token: recurringBookRes.body.cancelToken }),
    headers: { 'content-type': 'application/json', origin: 'https://www.smartsprosolutions.com' },
    clientIp: '10.0.23.3'
  });
  assert.equal(skipNextCycleRes.status, 200);
  assert.equal(skipNextCycleRes.body.date, '2026-11-13');
  assert.equal(slotStatus('2026-11-13', '11:00-14:00'), 'AVAILABLE');
  assert.equal(slotStatus('2026-11-20', '11:00-14:00'), 'BOOKED');
});








