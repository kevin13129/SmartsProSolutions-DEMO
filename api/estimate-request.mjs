import { defaultIntakeService, readBoundedBody, resolveClientIp } from '../server/intake-service.mjs';
import { headers as securityHeaders } from '../scripts/build.mjs';

/**
 * Vercel Serverless Function: POST /api/estimate-request
 * Validates customer contact details, recalculates authoritative flat-rate estimate,
 * verifies calendar slot availability, and dispatches automated email + .ics calendar invite.
 */
export default async function handler(req, res) {
  Object.entries(securityHeaders).forEach(([key, value]) => res.setHeader(key, value));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('CDN-Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ success: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' }));
    return;
  }

  const rawBody = await readBoundedBody(req);
  const clientIp = resolveClientIp(req);

  const result = await defaultIntakeService.processEstimateRequest({
    rawBody,
    headers: req.headers,
    clientIp
  });

  Object.entries(result.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
  res.statusCode = result.status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(result.body));
}
