import { defaultIntakeService, readBoundedBody, resolveClientIp } from '../server/intake-service.mjs';
import { headers as securityHeaders } from '../scripts/build.mjs';

/**
 * Vercel Serverless Function: GET / POST /api/cancel-appointment
 * Two-step HMAC-signed customer self-cancellation workflow.
 * - GET renders a strict-CSP zero-mutation confirmation page (immune to email link scanners).
 * - POST enforces the 24-hour Central Time cutoff, frees ONLY the single target date on
 *   Google Calendar & smartsprosolutions.com (preserving future recurring visits), and emails
 *   both the business owner and customer.
 */
export default async function handler(req, res) {
  Object.entries(securityHeaders).forEach(([key, value]) => res.setHeader(key, value));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('CDN-Cache-Control', 'no-store');

  if (req.method === 'GET' || req.method === 'HEAD') {
    const parsedUrl = new URL(req.url || '/api/cancel-appointment', 'https://www.smartsprosolutions.com');
    const token = parsedUrl.searchParams.get('token') || '';
    const clientIp = resolveClientIp(req);
    const page = defaultIntakeService.renderCustomerCancelPage(token, { clientIp });
    Object.entries(page.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
    res.statusCode = page.status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.method === 'HEAD' ? undefined : page.html);
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, POST');
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ success: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' }));
    return;
  }

  const rawBody = await readBoundedBody(req);
  const clientIp = resolveClientIp(req);

  const result = await defaultIntakeService.processCustomerCancelRequest({
    rawBody,
    headers: req.headers,
    clientIp
  });

  Object.entries(result.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
  res.statusCode = result.status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(result.body));
}
