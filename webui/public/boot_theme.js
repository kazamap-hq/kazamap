// Light or dark for the startup skeleton (index.html). Puts the theme the user chose (color_mode in localStorage; src/data/theme/index.tsx) on <html data-kz-boot>.
// Without a choice nothing is set and the CSS in index.html follows the OS (prefers-color-scheme). An external file, because CSP script-src 'self' blocks inline scripts
try {
  var mode = localStorage.getItem("color_mode")
  if (mode === "light" || mode === "dark") { document.documentElement.setAttribute("data-kz-boot", mode) }
} catch (e) { /* If localStorage cannot be read, follow the OS */ }
