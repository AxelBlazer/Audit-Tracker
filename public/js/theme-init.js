// Applied before paint so the correct theme is already active on first
// render - avoids a light-then-dark flash on load. External file (loaded
// synchronously in <head>) so the CSP can forbid inline scripts entirely.
(function () {
  try {
    var saved = localStorage.getItem('audit-tracker-theme');
    if (saved === 'dark' || (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
  } catch (e) {}
})();
