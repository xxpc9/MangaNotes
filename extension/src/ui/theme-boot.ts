// Runs in <head> of the extension's own pages (popup, settings) before anything is drawn. The real settings live in
// browser storage, which a page can only read asynchronously, after its first paint: until then the page would show
// the system's theme (a light flash for a Dark choice on a light system). This reads the copy applyPageTheme keeps in
// the extension's own localStorage, which is synchronous. The popup's width is kept the same way, so it doesn't jump.
try {
  const theme = localStorage.getItem("mn-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  const width = Number(localStorage.getItem("mn-popup-width"));
  if (width >= 200 && width <= 800) document.documentElement.style.setProperty("--mn-popup-width", `${width}px`);
} catch {
  // no localStorage: the page applies its settings a moment later, as before
}
