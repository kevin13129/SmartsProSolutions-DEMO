import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headers, output, publicFiles } from './build.mjs';
import { defaultIntakeService, readBoundedBody } from '../server/intake-service.mjs';

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

// Local preview only: binds to loopback and serves the public manifest, never
// the repository root. Production TLS/edge protections belong to the host.
export function createPreviewServer({
  allowFraming = false,
  intakeService = defaultIntakeService
} = {}) {
  return http.createServer(async (req, res) => {
    const localHeaders = { ...headers };
    delete localHeaders['Strict-Transport-Security'];
    localHeaders['Content-Security-Policy'] = localHeaders['Content-Security-Policy'].replace('; upgrade-insecure-requests', '');
    if (allowFraming) {
      delete localHeaders['X-Frame-Options'];
      delete localHeaders['Cross-Origin-Opener-Policy'];
      delete localHeaders['Cross-Origin-Resource-Policy'];
      localHeaders['Content-Security-Policy'] = localHeaders['Content-Security-Policy'].replace("; frame-ancestors 'none'", '');
    }
    // Headers are set on every response, including errors.
    Object.entries(localHeaders).forEach(([key, value]) => res.setHeader(key, value));

    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : 'Bad request');
      return;
    }

    if (pathname === '/api/calendar-availability') {
      res.setHeader('Cache-Control', 'no-store');
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' }));
        return;
      }
      const clientIp = req.socket?.remoteAddress || '127.0.0.1';
      if (typeof intakeService.checkCalendarAvailabilityRateLimit === 'function') {
        const availLimit = intakeService.checkCalendarAvailabilityRateLimit(clientIp);
        if (!availLimit.allowed) {
          res.setHeader('Retry-After', String(availLimit.retryAfterSeconds));
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            req.method === 'HEAD'
              ? undefined
              : JSON.stringify({
                  success: false,
                  code: 'RATE_LIMITED',
                  message: 'Too many schedule refresh requests. Please wait a moment and try again.'
                })
          );
          return;
        }
      }
      const availabilityPayload = intakeService.getCalendarAvailabilityAsync
        ? await intakeService.getCalendarAvailabilityAsync()
        : intakeService.getCalendarAvailability();
      const data = JSON.stringify(availabilityPayload);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : data);
      return;
    }

    if (pathname === '/api/estimate-request') {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' }));
        return;
      }
      const rawBody = await readBoundedBody(req);
      const clientIp = req.socket?.remoteAddress || '127.0.0.1';
      const result = await intakeService.processEstimateRequest({
        rawBody,
        headers: req.headers,
        clientIp
      });
      Object.entries(result.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
      res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result.body));
      return;
    }

    if (pathname === '/api/finish-early') {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET' || req.method === 'HEAD') {
        const parsedUrl = new URL(req.url, 'http://localhost');
        const token = parsedUrl.searchParams.get('token') || '';
        const clientIp = req.socket?.remoteAddress || '127.0.0.1';
        const page = intakeService.renderFinishEarlyPage(token, { clientIp });
        Object.entries(page.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
        res.writeHead(page.status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : page.html);
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'GET, HEAD, POST', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' }));
        return;
      }
      const rawBody = await readBoundedBody(req);
      const clientIp = req.socket?.remoteAddress || '127.0.0.1';
      const result = await intakeService.processFinishEarlyRequest({
        rawBody,
        headers: req.headers,
        clientIp
      });
      Object.entries(result.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
      res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result.body));
      return;
    }

    if (pathname === '/api/cancel-appointment') {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET' || req.method === 'HEAD') {
        const parsedUrl = new URL(req.url, 'http://localhost');
        const token = parsedUrl.searchParams.get('token') || '';
        const clientIp = req.socket?.remoteAddress || '127.0.0.1';
        const page = intakeService.renderCustomerCancelPage(token, { clientIp });
        Object.entries(page.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
        res.writeHead(page.status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : page.html);
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'GET, HEAD, POST', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' }));
        return;
      }
      const rawBody = await readBoundedBody(req);
      const clientIp = req.socket?.remoteAddress || '127.0.0.1';
      const result = await intakeService.processCustomerCancelRequest({
        rawBody,
        headers: req.headers,
        clientIp
      });
      Object.entries(result.headers || {}).forEach(([k, v]) => res.setHeader(k, v));
      res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result.body));
      return;
    }

    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }
    try {
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      const approved = publicFiles.includes(file);
      const targetFile = approved ? file : '404.html';
      const data = await readFile(resolve(output, targetFile));
      const contentType = mime[extname(targetFile)];
      const rangeHeader = approved && extname(targetFile) === '.mp4' ? req.headers.range : '';
      if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
        const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
        const start = startStr ? Number.parseInt(startStr, 10) : 0;
        const end = endStr ? Math.min(Number.parseInt(endStr, 10), data.length - 1) : data.length - 1;
        if (!Number.isNaN(start) && !Number.isNaN(end) && start <= end && start < data.length) {
          const chunk = data.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${data.length}`,
            'Content-Length': String(chunk.length)
          });
          res.end(req.method === 'HEAD' ? undefined : chunk);
          return;
        }
      }
      res.writeHead(approved ? 200 : 404, {
        'Content-Type': contentType,
        ...(approved && extname(targetFile) === '.mp4' ? { 'Accept-Ranges': 'bytes', 'Content-Length': String(data.length) } : {})
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : 'Bad request');
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const isHostedPreview = Boolean(process.env.K_SERVICE || process.env.APP_URL);
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || (isHostedPreview ? '0.0.0.0' : '127.0.0.1');
  const allowFraming = process.env.ALLOW_PREVIEW_FRAMING === '1' || isHostedPreview;
  const server = createPreviewServer({ allowFraming });
  server.listen(port, host, () => console.log(`Security preview: http://${host}:${port}`));
}
