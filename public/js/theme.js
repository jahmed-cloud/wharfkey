// Loaded before the page is drawn, so a saved light or dark choice never flashes.
(function applyTheme() {
  try {
    const theme = localStorage.getItem('theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  } catch {
    /* storage is off: follow Windows */
  }
}());

// The same for the menu: small (icons with a word) on a narrow window, or when you chose that.
(function applyMenu() {
  const narrow = matchMedia('(min-width: 761px) and (max-width: 1239px)');
  const wide = matchMedia('(min-width: 1240px)');
  function draw() {
    let small = false;
    try {
      small = localStorage.getItem('menu') === 'small';
    } catch {
      /* storage is off: the usual size */
    }
    document.documentElement.classList.toggle('rail', narrow.matches || (wide.matches && small));
  }
  narrow.addEventListener('change', draw);
  wide.addEventListener('change', draw);
  window.addEventListener('menu-size', draw);
  draw();
}());
