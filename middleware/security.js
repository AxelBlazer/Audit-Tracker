// Defense-in-depth HTTP hardening for the whole app.
// - CSP without 'unsafe-inline' for scripts (all JS is served from 'self'
//   files; the login/theme bootstrap scripts were externalised for this).
//   Styles keep 'unsafe-inline' because templates use style attributes.
//   Third-party scripts, frames, plugins, base-tag hijacking and mixed
//   content are blocked either way.
// - CSRF origin check: browsers send Origin on state-changing requests; a
//   cross-site form/fetch cannot silently hit our JSON/FormData APIs. An
//   unsafe /api request must now present a matching Origin, or (when a
//   proxy/browser strips Origin) a matching Referer - a request with
//   neither is rejected rather than trusted.
// - path guard: reject traversal / null-byte / backslash URL paths before
//   anything (including express.static) sees them.
// - responses: no-store for API JSON (never cached by browsers/proxies,
//   including back-forward cache after logout), no-cache for HTML pages.

function isUnsafeMethod(method) {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

function securityMiddleware(req, res, next) {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'"
  ].join('; ');
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-site');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (req.secure || process.env.SECURE_COOKIES === '1') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  const reqPath = req.path || '';
  if (reqPath.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  } else if (reqPath === '/' || reqPath === '/login' || reqPath === '/app' || reqPath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache');
  }

  const pathname = (req.originalUrl || req.url || '').split('?')[0];
  let decoded = pathname;
  try { decoded = decodeURIComponent(pathname); } catch (e) {
    return res.status(400).json({ error: 'Malformed request path.' });
  }
  if (decoded.includes('\0') || decoded.includes('\\') || /(^|\/)\.\.(\/|$)/.test(decoded)) {
    return res.status(400).json({ error: 'Invalid request path.' });
  }

  if (isUnsafeMethod(req.method) && req.path.startsWith('/api/')) {
    const expected = `${req.protocol}://${req.headers.host}`;
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    if (origin) {
      if (origin !== expected) {
        return res.status(403).json({ error: 'Request origin is not allowed.' });
      }
    } else if (referer) {
      if (referer !== expected && !referer.startsWith(`${expected}/`)) {
        return res.status(403).json({ error: 'Request origin is not allowed.' });
      }
    } else {
      // No Origin and no Referer: a same-site browser fetch/form always
      // sends at least one of them; don't trust a request presenting
      // neither (also stops header-stripped CSRF probes).
      return res.status(403).json({ error: 'Request origin is not allowed.' });
    }
  }

  next();
}

module.exports = securityMiddleware;
