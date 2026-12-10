// Apply the saved theme before the first paint: React mounts later, and
// without this a light-theme user sees a dark flash on every reload.
try {
  var savedTheme = localStorage.getItem('tunneldesk-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.dataset.theme = savedTheme;
  }
} catch (error) {
  /* private mode: keep the default dark theme */
}
