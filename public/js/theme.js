// Loaded before the page is drawn, so a saved light or dark choice never flashes.
(function applyTheme() {
  try {
    const theme = localStorage.getItem('theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  } catch {
    /* storage is off: follow Windows */
  }
}());
