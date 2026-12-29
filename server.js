require('dotenv').config();
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const session = require('express-session');
const secrets = require('./lib/secrets');
const { loadTlsOptions } = require('./lib/tls');

const { run: initDb } = require('./db/init');

// Create tables + seed the master account before anything else touches the DB.
initDb();

const app = express();
// Don't advertise the framework (removes the default X-Powered-By header).
app.disable('x-powered-by');
const PORT = process.env.PORT || 4000;
// 0.0.0.0 = listen on every network interface on this machine, not just
// localhost. This is what makes the app reachable via the server's LAN
// hostname/IP from other machines, not only from the server itself.
const HOST = process.env.HOST || '0.0.0.0';

// HTTPS (data in transit): opt-in via TLS_ENABLED=1 in .env. The cert/key
// come from certs/server.crt + certs/server.key by default (npm run cert).
// Fail loudly if TLS is enabled but the files are missing - never silently
// serve plain HTTP when the operator asked for HTTPS.
let tlsOptions = null;
try {
  tlsOptions = loadTlsOptions();
} catch (err) {
  console.error(`\n${err.message}\n`);
  process.exit(1);
}
const USE_HTTPS = !!tlsOptions;
// Behind a TLS-terminating reverse proxy instead of serving HTTPS directly?
// Set TRUST_PROXY=1 so req.secure / the CSRF origin check see the real scheme.
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: true, limit: '256kb' }));
app.use(require('./middleware/security'));

// Idle auto-logout: any signed-in user is logged out after 5 minutes with
// no activity. `rolling: true` re-issues the cookie on every response, so
// the 5-minute window is inactivity-based (sliding), not a hard "5 minutes
// after login" cutoff - an active user is never kicked mid-task. The client
// mirrors this (see setupIdleLogout in public/js/app.js): it warns 1 minute
// before the deadline and logs out on the dot, even if no further request
// happens to be made. Override with SESSION_IDLE_MINUTES in .env if needed.
const SESSION_IDLE_MS = (parseInt(process.env.SESSION_IDLE_MINUTES, 10) || 5) * 60 * 1000;
app.use(session({
  // No .env required: a strong random secret is generated once in
  // data/secrets.json and reused on every restart. SESSION_SECRET in .env
  // still overrides it for deployments that manage secrets externally.
  secret: process.env.SESSION_SECRET || secrets.session,
  name: 'audit.sid',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    // On automatically when serving HTTPS directly (TLS_ENABLED=1), or via
    // SECURE_COOKIES=1 when a reverse proxy terminates TLS. The app is also
    // used over plain HTTP on the LAN, so this can't be on by default when
    // neither applies (the browser simply won't store/send the cookie).
    secure: process.env.SECURE_COOKIES === '1' || USE_HTTPS,
    maxAge: SESSION_IDLE_MS
  }
}));

// API routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/banks', require('./routes/banks'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/purchase-orders', require('./routes/purchaseOrders'));
app.use('/api/exports', require('./routes/exports'));
app.use('/api/delete-requests', require('./routes/deleteRequests'));
app.use('/api/activity', require('./routes/activity'));
app.use('/api/logs', require('./routes/logs'));
app.use('/api/dashboard', require('./routes/dashboard'));

// Static frontend (HTML always revalidates so a redesigned page/scripts
// can't strand returning users on a cached shell)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Clean URLs for the SPA: the browser always shows /login or /app instead
// of the physical .html filenames or a #hash. The old paths keep working
// for existing bookmarks.
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/app', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.use((err, req, res, next) => {
  console.error(err);
  if (err.code === 'ERR_BLOCKED_FILE_TYPE') {
    return res.status(400).json({ error: 'This file type is not allowed (executables and scripts cannot be uploaded).' });
  }
  if (err.code === 'LIMIT_FILE_SIZE') {
    const maxMb = parseInt(process.env.MAX_UPLOAD_MB, 10) || 2048;
    return res.status(413).json({ error: `File is too large (limit is ${maxMb}MB - set MAX_UPLOAD_MB in .env to change it).` });
  }
  if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_PART_COUNT' || err.code === 'LIMIT_FIELD_COUNT' || err.code === 'LIMIT_FIELD_VALUE' || err.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: 'Upload rejected: too many files/fields, or an unexpected file field.' });
  }
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid or oversized request body.' });
  }
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

const server = USE_HTTPS
  ? https.createServer(tlsOptions, app)
  : http.createServer(app);
const PROTOCOL = USE_HTTPS ? 'https' : 'http';
// Drop clients that take too long even to send request headers (slowloris).
server.headersTimeout = 30000;
server.listen(PORT, HOST, () => {
  console.log(`Audit Tracker running on port ${PORT} (${PROTOCOL.toUpperCase()})`);
  console.log(`  Local:   ${PROTOCOL}://localhost:${PORT}`);
  console.log(`  Network: ${PROTOCOL}://<this-machine's-hostname-or-IP>:${PORT}`);
  if (USE_HTTPS) {
    console.log('  TLS is on (self-signed certificate). Browsers will warn until certs/server.crt');
    console.log('  is trusted - see README "HTTPS and encryption at rest". Use https://, not http://.');
  } else {
    console.log('  Plain HTTP: traffic (incl. passwords) is readable on the network. Run');
    console.log('  `npm run cert`, set TLS_ENABLED=1 in .env and restart to enable HTTPS.');
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} is already in use on this machine.`);
    console.error('Something else - maybe another copy of this app, or a Windows service you set up earlier (e.g. via NSSM) - is already listening on it.');
    console.error(`Windows: find what's using it with   netstat -ano | findstr :${PORT}`);
    console.error('That prints a PID in the last column - stop that process, or a service pointing at it, then try again.');
    console.error(`Or, change PORT in .env to a free port instead.\n`);
    process.exit(1);
  }
  throw err;
});
