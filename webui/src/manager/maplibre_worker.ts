import { setWorkerUrl } from "maplibre-gl"
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url"

/**
 * Sets the MapLibre worker URL (once, before any map is created; called from main.tsx).
 * maplibre-gl 6 is ESM only, and the default worker URL is next to maplibre-gl.mjs (derived from import.meta.url). When vite bundles it, the worker is not placed next
 * to it (.vite/deps in dev, a chunk in build), so the worker file is served with ?url and that URL is passed (same origin; the CSP is worker-src 'self').
 */
export const SetMapLibreWorkerUrl = () => setWorkerUrl(workerUrl)
