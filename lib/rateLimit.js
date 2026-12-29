// Small in-memory rate limiter for authentication/sensitive endpoints.
// Entries expire automatically; a Map is enough for this single-process app.
//
// Three operations (the plain call keeps the old count-every-call behaviour
// for existing callers):
//   limit(key)  - check + count one attempt; {ok:false,...} once over max
//   limit.check(key) - was this key already over the limit? (no counting)
//   limit.hit(key)   - count one failed attempt
//   limit.reset(key) - clear a key (call on successful authentication so a
//                      legitimate user isn't locked out by earlier typos)
// Keys are capped (oldest evicted) so an attacker spraying distinct keys
// (e.g. random usernames) can't grow the Map without bound.

const MAX_KEYS = 10000;

function createLimiter({ windowMs, max, message }) {
  const hits = new Map();

  function prune(now) {
    if (hits.size <= MAX_KEYS) return;
    for (const [k, v] of hits) {
      if (now >= v.resetAt) hits.delete(k);
      if (hits.size <= MAX_KEYS) return;
    }
    // Still over the cap (all fresh): evict oldest-inserted keys.
    for (const k of hits.keys()) {
      if (hits.size <= MAX_KEYS) break;
      hits.delete(k);
    }
  }

  function check(key) {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now >= entry.resetAt) return { ok: true };
    if (entry.count >= max) {
      return {
        ok: false,
        retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        message: message || 'Too many attempts. Try again later.'
      };
    }
    return { ok: true };
  }

  function hit(key) {
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    prune(now);
  }

  function limit(key) {
    const verdict = check(key);
    if (!verdict.ok) return verdict;
    hit(key);
    return { ok: true };
  }

  limit.check = check;
  limit.hit = hit;
  limit.reset = (key) => { hits.delete(key); };
  return limit;
}

module.exports = { createLimiter };
