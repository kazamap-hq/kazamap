import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import { RootErrorBoundary } from '@_components/errorBoundary'
import { InstallWindowErrorRecording } from '@_manager/error_report'
import { SetMapLibreWorkerUrl } from '@_manager/maplibre_worker'
import { RegisterUiFonts } from '@_manager/ui_fonts'
// UI fonts are bundled (no CDN). Latin uses Outfit (variable). Fonts for other scripts come from language packs
// (ja_jp: M PLUS Rounded 1c, split finely by unicode-range so only the glyphs shown on screen are loaded).
import '@fontsource-variable/outfit'

// Records window error and unhandledrejection events locally (only those after passing the gateway are recorded).
InstallWindowErrorRecording()
// After an upgrade, an old page left open gets 404s for components not yet loaded (lazy imports), because the old files
// are removed along with index.html. On a load failure, reload the page once to get the new version.
// To avoid looping when failures continue after the reload (e.g. a server problem), a second failure within 30 seconds shows the error instead.
window.addEventListener("vite:preloadError", (event) => {
    const key = "kazamap:preload_error_reload_at"
    try {
        const last = Number(sessionStorage.getItem(key) ?? 0)
        if (Date.now() - last < 30_000) return
        sessionStorage.setItem(key, String(Date.now()))
    } catch { return }
    event.preventDefault()
    window.location.reload()
})
// MapLibre worker URL (must be set before any map is created)
SetMapLibreWorkerUrl()
// Register the language packs' UI fonts (not awaited; the OS font is used until they load)
void RegisterUiFonts()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
)
