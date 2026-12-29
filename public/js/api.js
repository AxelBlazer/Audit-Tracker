// public/js/api.js
// Thin wrapper around fetch so app.js doesn't repeat header/error handling.

const api = {
  async request(method, url, body, isForm) {
    const opts = { method, headers: {} };
    if (body && !isForm) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    } else if (body && isForm) {
      opts.body = body; // FormData sets its own content-type
    }
    const res = await fetch(url, opts);
    let data = {};
    try { data = await res.json(); } catch (e) { /* no body, e.g. 204 */ }
    if (!res.ok) {
      // Session expired / idle-logged-out server-side: send the user back
      // to the login page instead of leaving them on a dead dashboard.
      if (res.status === 401 && !url.includes('/api/auth/login') && !window.location.pathname.endsWith('/login')) {
        // app.js snapshots the live view (hash, filters, page) first; the
        // login page then sends the user back to exactly where they were.
        if (typeof saveCurrentPosition === 'function') saveCurrentPosition();
        window.location.href = '/login?expired=1';
      }
      const message = data && data.error ? data.error : `Request failed (${res.status})`;
      throw new Error(message);
    }
    return data;
  },
  get(url) { return this.request('GET', url); },
  post(url, body) { return this.request('POST', url, body); },
  put(url, body) { return this.request('PUT', url, body); },
  del(url) { return this.request('DELETE', url); },
  upload(url, formData) { return this.request('POST', url, formData, true); }
};
