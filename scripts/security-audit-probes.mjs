// Offline diagnostic for the 2026-12-16 audit, not a release acceptance test.
// Uses synthetic records and fake transports; never reads .env or contacts providers.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createIntakeService } from '../server/intake-service.mjs';

const originalFetch = globalThis.fetch;
const envKeys = ['EMAIL_WEBHOOK_URL', 'EMAIL_WEBHOOK_SECRET', 'RESEND_API_KEY', 'FINISH_EARLY_SECRET'];
const originalEnv = new Map(envKeys.map(key => [key, process.env[key]]));
for (const key of envKeys) delete process.env[key];
globalThis.fetch = async () => { throw new Error('External network forbidden in audit probes'); };

const fixedNow = new Date('2026-12-16T15:00:00Z');
const options = {
  nowFn: () => fixedNow,
  finishEarlySecret: 'synthetic-audit-only-signing-key-not-a-production-secret',
  ownerEmail: 'owner@example.com'
};
const payload = {
  customer: {
    firstName: 'Audit', lastName: 'Tester', phone: '(318) 555-0142',
    email: 'audit@example.com', notes: ''
  },
  appointment: { preferredDate: '2026-12-18', preferredWindow: '08:00-11:00' },
  quote: {
    serviceCategory: 'residential', serviceType: 'standard', propertyType: '',
    scopeMode: 'full', bedrooms: 3, fullBaths: 2, halfBaths: 0, sqft: 2000,
    additionalInfo: {
      hasPets: 'yes', lastCleaned: '1-3 Months ago',
      occupancy: 'Occupied, we live there', condition: 'Average, normal use'
    },
    frequency: 'weekly', addons: { fridge: 1, fridgeDouble: 0, oven: 0, pets: 1 }
  },
  companyWebsite: ''
};
const request = (body, key = '') => ({
  rawBody: JSON.stringify(body), clientIp: '192.0.2.10',
  headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }
});
const delivered = async () => ({ delivered: true, provider: 'audit-stub' });
const results = {};

try {
  // Force both identical requests to reach the side-effect boundary before either finishes.
  let release;
  let dispatches = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const timer = setTimeout(release, 1000);
  const concurrent = createIntakeService({ ...options, mailTransport: async () => {
    dispatches++;
    if (dispatches === 2) release();
    await gate;
    return delivered();
  } });
  const sameRequest = request(payload, 'audit-duplicate-key');
  const responses = await Promise.all([
    concurrent.processEstimateRequest(sameRequest),
    concurrent.processEstimateRequest(sameRequest)
  ]);
  clearTimeout(timer);
  results.concurrentIdenticalRequest = {
    statuses: responses.map(r => r.status), dispatches,
    distinctReferences: new Set(responses.map(r => r.body.referenceCode)).size
  };

  const firstInstance = createIntakeService({ ...options, mailTransport: delivered });
  const initial = await firstInstance.processEstimateRequest(request(payload));
  assert.equal(initial.status, 200, 'Synthetic fixture must validate');
  const upgradePayload = structuredClone(payload);
  upgradePayload.updateToken = initial.body.updateToken;
  upgradePayload.quote.addons.oven = 1;
  const upgrade = await firstInstance.processEstimateRequest(request(upgradePayload));
  assert.equal(upgrade.status, 200, 'Synthetic upgrade must validate');
  const stalePayload = structuredClone(payload);
  stalePayload.updateToken = initial.body.updateToken;
  stalePayload.customer.notes = 'Please focus on the kitchen counters.';
  const sameInstanceReplay = await firstInstance.processEstimateRequest(request(stalePayload));
  const freshInstance = createIntakeService({ ...options, mailTransport: delivered });
  const freshInstanceReplay = await freshInstance.processEstimateRequest(request(stalePayload));
  results.staleEditToken = {
    sameInstanceStatus: sameInstanceReplay.status,
    sameInstanceCode: sameInstanceReplay.body.code,
    freshInstanceStatus: freshInstanceReplay.status,
    upgradedTotal: upgrade.body.verifiedEstimate.grandTotal,
    replayedTotal: freshInstanceReplay.body.verifiedEstimate?.grandTotal
  };

  process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/offline-audit-fixture/exec';
  for (const availabilityFails of [false, true]) {
    globalThis.fetch = async (_url, init = {}) => {
      if ((init.method || 'GET') === 'GET') {
        if (availabilityFails) throw new Error('Synthetic calendar outage');
        return Response.json({ ok: true, busyIntervals: [] });
      }
      return Response.json({
        ok: true, ownerEmailSent: true, customerEmailSent: true,
        calendarSynced: false, calendarVerified: false,
        calendarSyncMode: 'error', calendarSyncError: 'Synthetic calendar write failure'
      });
    };
    const service = createIntakeService(options);
    const response = await service.processEstimateRequest(request(payload));
    const availability = await service.getCalendarAvailabilityAsync();
    results[availabilityFails ? 'calendarReadAndWriteFailure' : 'calendarWriteFailure'] = {
      status: response.status, success: response.body.success,
      remoteCalendarSynced: availability.remoteCalendarSynced,
      busyIntervalCount: availability.busyIntervals.length
    };
  }

  delete process.env.EMAIL_WEBHOOK_URL;
  process.env.RESEND_API_KEY = 'synthetic-audit-key';
  let resendCalls = 0;
  globalThis.fetch = async () => {
    resendCalls++;
    return resendCalls === 1
      ? Response.json({ id: 'synthetic-owner-message' })
      : Response.json({ error: 'Synthetic customer delivery failure' }, { status: 500 });
  };
  const resendService = createIntakeService(options);
  const resendResponse = await resendService.processEstimateRequest(request(payload));
  results.resendCustomerFailure = {
    providerCalls: resendCalls, customerProviderStatus: 500,
    status: resendResponse.status, success: resendResponse.body.success
  };

  // Execute the documented Apps Script auth helper with an absent Script Property.
  const handoff = await readFile(new URL('../docs/SECURITY-HANDOFF.md', import.meta.url), 'utf8');
  const start = handoff.indexOf('function constantTimeEqualsHex_(');
  const end = handoff.indexOf('function doPost(', start);
  assert.ok(start >= 0 && end > start, 'Documented auth helper must be located');
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) }
  });
  vm.runInContext(handoff.slice(start, end), context, { timeout: 1000 });
  results.webhookWithoutSecret = {
    unsignedActionAccepted: vm.runInContext(
      "verifyWebhookAuth_({ action: 'finishEarly', referenceCode: 'SPS-SYNTHETIC' })",
      context, { timeout: 1000 }
    )
  };
  console.log(JSON.stringify(results, null, 2));
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
