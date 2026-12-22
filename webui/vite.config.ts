import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { ThirdPartyNotices } from '../shared/tools/third_party_notices.mjs'
import ts from 'typescript'
import { GUARDED_DIR, GUARDED_SOURCES, GuardFile } from '../plugin-api/guard_keys.mjs'
// Vite config for the web UI: dev proxies to the api and tile-server, and build plugins (third-party notices, pack filtering,
// locale preload, source maps, guarded pack copies in dev).

// The kazamap version (version in the root package.json; same number as the api, see shared/helpers/build_id.ts).
// Baked in only for builds (dev has no version and is not compared with the api's).
const buildId = (command: string): string | undefined => command === 'build'
  ? JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf-8')).version
  : undefined

// The web UI CSP ($kazamap_csp in nginx.conf.template). In strict mode the web UI adds it with <meta> (src/manager/csp.ts),
// so the same string is baked in here (the policy lives in one place: nginx.conf.template).
const cspPolicy = (): string => {
  const m = readFileSync(path.resolve(__dirname, 'nginx.conf.template'), 'utf-8').match(/map \$host \$kazamap_csp \{\s*default "([^"]+)";/)
  if (!m) throw new Error('nginx.conf.template: $kazamap_csp not found')
  return m[1]
}

// ?worker workers are built in a separate bundle and do not show up in the main generateBundle (e.g. dt-sql-parser and antlr4ng in the SQL completion worker).
// Collect the worker bundles' modules here for the notices (workers are built during the main bundle, so this runs before the main generateBundle).
const workerModuleIds = new Set<string>()
const collectWorkerModules = (): Plugin => ({
  name: 'kazamap-worker-modules',
  apply: 'build',
  generateBundle(_, bundle) {
    for (const o of Object.values(bundle)) { if (o.type === 'chunk') o.moduleIds.forEach(id => workerModuleIds.add(id)) }
  },
})

// Third-party notices for what we ship. Looks up packages from the modules in the bundle (workers included) and emits /THIRD_PARTY_NOTICES.txt.
const thirdPartyNotices = (): Plugin => ({
  name: 'kazamap-third-party-notices',
  apply: 'build',
  generateBundle(_, bundle) {
    const moduleIds = [...Object.values(bundle).flatMap(o => o.type === 'chunk' ? o.moduleIds : []), ...workerModuleIds]
    const { text, count, missing } = ThirdPartyNotices({ moduleIds, target: 'webui' })
    this.emitFile({ type: 'asset', fileName: 'THIRD_PARTY_NOTICES.txt', source: text })
    this.info(`THIRD_PARTY_NOTICES.txt: ${count} packages`)
    if (missing.length) this.warn(`no license file: ${missing.join(', ')}`)
  },
})

// In dev, mirrors changes to region packs' shared/ into the guarded copies (shared/plugins.guarded/, with a[k] rewritten; plugins.gen.ts imports the copies).
// The copies are made by gen.mjs in predev, and the watched sources come from sources.json written by gen.mjs. Adding a pack or changing a manifest
// needs gen.mjs to run again (restart vite). Builds bundle the copies made by gen.mjs in prebuild as they are.
const guardPacks = (): Plugin => ({
  name: 'kazamap-guard-packs',
  apply: 'serve',
  configureServer(server) {
    const guardedRoot = path.resolve(__dirname, '../shared', GUARDED_DIR)
    let sources: Record<string, string>
    try { sources = JSON.parse(readFileSync(path.join(guardedRoot, GUARDED_SOURCES), 'utf-8')) } catch { return }
    const pairs = Object.entries(sources).map(([name, src]) => ({ src: path.resolve(guardedRoot, src), out: path.join(guardedRoot, name, 'shared') }))
    for (const p of pairs) server.watcher.add(p.src)
    const sync = (file: string) => {
      const p = pairs.find(x => file.startsWith(x.src + path.sep))
      if (!p) return
      try { GuardFile(ts, p.src, p.out, file) } catch (e) { server.config.logger.warn(`[plugins] guard failed: ${(e as Error).message}`) }
    }
    server.watcher.on('add', sync).on('change', sync).on('unlink', sync)
  },
})

// Source maps: error report triage maps stack positions back to the source and passes the surrounding source to the AI's first look.
// Only when KAZAMAP_SOURCEMAP=1 (the kazamap-ops workflow sets it with --build-arg). build.sourcemap: 'hidden' writes .map files without a sourceMappingURL
// in the bundle; this moves them to sourcemaps/ outside dist. They are not in the shipped image (nginx html): the kazamap-ops workflow takes them from /app/sourcemaps in the builder stage.
const moveSourcemaps = (): Plugin => {
  let outDir = ''
  return {
    name: 'kazamap-move-sourcemaps',
    apply: 'build',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir) },
    closeBundle() {
      // If the bundle failed, outDir does not exist. Do nothing, so a failure here does not hide the real error.
      if (!existsSync(outDir)) return
      const mapsDir = path.resolve(outDir, '../sourcemaps')
      rmSync(mapsDir, { recursive: true, force: true })
      for (const rel of readdirSync(outDir, { recursive: true }) as string[]) {
        if (!rel.endsWith('.map')) continue
        mkdirSync(path.dirname(path.join(mapsDir, rel)), { recursive: true })
        renameSync(path.join(outDir, rel), path.join(mapsDir, rel))
      }
    },
  }
}

// In dev, serves fonts added at runtime (the api puts them in the font_store volume) under /fonts/. Like nginx in production, the volume is checked before public/fonts
// (location /fonts/ in nginx.conf.template). The dev web UI mounts font_store read-only at /srv/kazamap-fonts/fonts (stack/docker-compose.yaml).
// Only /fonts/<fontstack>/<range>.pbf and LICENSE.txt are served (index files and work directories starting with "." are not). If not found, falls through to public/fonts.
const FONT_STORE_DIR = '/srv/kazamap-fonts/fonts'
const addedFonts = (): Plugin => ({
  name: 'kazamap-added-fonts',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const m = (req.url ?? '').split('?')[0].match(/^\/fonts\/([^/]+)\/([0-9]{1,5}-[0-9]{1,5}\.pbf|LICENSE\.txt)$/)
      if (!m) return next()
      let stack: string
      try { stack = decodeURIComponent(m[1]) } catch { return next() }
      if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(stack)) return next()
      let body: Buffer
      try { body = readFileSync(path.join(FONT_STORE_DIR, stack, m[2])) } catch { return next() }
      res.setHeader('Content-Type', m[2].endsWith('.pbf') ? 'application/x-protobuf' : 'text/plain; charset=utf-8')
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.end(body)
    })
  },
})

// Packs included in the build (dir and bundle in shared/plugins.gen.ts written by gen.mjs). import.meta.glob in src (locales, ui_fonts, guides)
// picks up everything under plugins/, so files of packs excluded by KAZAMAP_PLUGINS or rejected by the signature or code check would also end up in dist.
// The JS of rejected packs must not be served from the same origin (same policy as the styles in gen.mjs).
const PLUGINS_ROOT = path.resolve(__dirname, '../plugins')
const builtPacks = (): { dirs: Set<string>, bundles: Set<string> } => {
  const gen = readFileSync(path.resolve(__dirname, '../shared/plugins.gen.ts'), 'utf8')
  return {
    dirs: new Set([...gen.matchAll(/\bdir: "([^"]+)"/g)].map(m => m[1])),
    bundles: new Set([...gen.matchAll(/\bbundle: "([^"]+)"/g)].map(m => m[1])),
  }
}

/** Whether a file under plugins/ belongs to a pack in the build (directly under the pack, or directly under an included bundle). */
const isBuiltPackFile = (built: ReturnType<typeof builtPacks>, file: string): boolean => {
  const [a, b] = path.relative(PLUGINS_ROOT, file).split(path.sep)
  if (b && existsSync(path.join(PLUGINS_ROOT, a, b, 'kazamap-plugin.json'))) return built.dirs.has(`${a}/${b}`)
  return built.dirs.has(a) || built.bundles.has(a)
}

/** Turns files of packs not in the build into empty modules (so they do not appear in chunks or assets). */
const onlyBuiltPacks = (): Plugin => {
  let built: ReturnType<typeof builtPacks> | undefined
  return {
    name: 'kazamap-only-built-packs',
    apply: 'build',
    enforce: 'pre',
    buildStart() { built = builtPacks() },
    load(id) {
      const file = id.split('?')[0]
      if (!built || !file.startsWith(PLUGINS_ROOT + path.sep) || isBuiltPackFile(built, file)) return null
      // .json files are read later by vite's JSON plugin, so return JSON null instead of JS (the default export is null either way).
      // Returning JS broke a KAZAMAP_PLUGINS=none build on the ui_fonts index with "expected value at line 1 column 1".
      if (file.endsWith('.json')) return 'null\n'
      return 'export default null\n'
    },
  }
}

// Preloads the pack chunks for the initial UI language (the saved choice, or one matching the browser language) alongside the main bundle.
// Writes a language -> chunks (and the chunks they import) table to assets/locale-preload-<hash>.js, loaded from <head> in index.html
// (an external file, since CSP script-src 'self' blocks inline scripts). The language is chosen the same way as INITIAL_KEY in src/locales/index.tsx.
const LOCALE_CHUNK_RE = /\/plugins\/(?:[^/]+\/)?[^/]+\/webui\/locales\/([^/]+)\/index\.ts$/
const localePreload = (): Plugin => {
  let base = '/'
  let scriptFile: string | undefined
  return {
    name: 'kazamap-locale-preload',
    apply: 'build',
    // Decide the table's file name before vite writes index.html (which calls transformIndexHtml).
    enforce: 'pre',
    configResolved(c) { base = c.base },
    generateBundle(_, bundle) {
      const built = builtPacks()
      const table: Record<string, string[]> = {}
      const collect = (fileName: string, acc: Set<string>) => {
        const c = bundle[fileName]
        if (acc.has(fileName) || c?.type !== 'chunk' || c.isEntry) return
        acc.add(fileName)
        c.imports.forEach(f => collect(f, acc))
      }
      for (const c of Object.values(bundle)) {
        if (c.type !== 'chunk' || !c.facadeModuleId) continue
        const m = c.facadeModuleId.replaceAll('\\', '/').match(LOCALE_CHUNK_RE)
        if (!m || !isBuiltPackFile(built, c.facadeModuleId)) continue
        const files = new Set<string>()
        collect(c.fileName, files)
        ;(table[m[1]] ??= []).push(...[...files].map(f => base + f))
      }
      const source = `(function(){try{var t=${JSON.stringify(table)},core="en_US",k=null;` +
        `try{k=localStorage.getItem("locale")}catch(e){}` +
        `var keys=[core].concat(Object.keys(t));if(keys.indexOf(k)<0){k=null;` +
        `var ls=navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language];` +
        `for(var i=0;i<ls.length&&!k;i++){var p=String(ls[i]||"").split("-"),l=p[0].toLowerCase();if(!l)continue;` +
        `for(var j=0;j<keys.length&&!k;j++){if(keys[j].toLowerCase()===(l+"_"+(p[1]||"")).toLowerCase())k=keys[j]}` +
        `for(var j=0;j<keys.length&&!k;j++){if(keys[j].toLowerCase().indexOf(l+"_")===0)k=keys[j]}}}` +
        `(t[k]||[]).forEach(function(f){var a=document.createElement("link");a.rel="modulepreload";a.href=f;document.head.appendChild(a)})` +
        `}catch(e){}})();\n`
      scriptFile = this.getFileName(this.emitFile({ type: 'asset', name: 'locale-preload.js', source }))
    },
    transformIndexHtml: {
      order: 'post',
      handler: () => scriptFile ? [{ tag: 'script', attrs: { src: base + scriptFile }, injectTo: 'head-prepend' }] : [],
    },
  }
}

export default defineConfig(({ command }) => ({
  define: {
    'import.meta.env.VITE_KAZAMAP_BUILD_ID': JSON.stringify(buildId(command) ?? ''),
    'import.meta.env.VITE_KAZAMAP_CSP': JSON.stringify(cspPolicy()),
    // react-draggable 4.7.0 reads process.env.DRAGGABLE_DEBUG directly when a drag starts, a ReferenceError in the browser (dragging window headers breaks).
    'process.env.DRAGGABLE_DEBUG': 'undefined',
  },
  plugins: [
    react(),
    addedFonts(),
    thirdPartyNotices(),
    guardPacks(),
    moveSourcemaps(),
    onlyBuiltPacks(),
    localePreload(),
  ],
  build: {
    sourcemap: process.env.KAZAMAP_SOURCEMAP === '1' ? 'hidden' : false,
  },
  worker: {
    plugins: () => [collectWorkerModules()],
  },
  optimizeDeps: {
    force: true,
    // DuckDB-WASM (import preview) loads its worker and .wasm with ?url, so keep it out of pre-bundling.
    exclude: ['@duckdb/duckdb-wasm'],
  },
  resolve: {
    // shared (kazamap-shared) reads ansuko from its own node_modules, which would be a separate instance from the web UI's.
    // The ja plugin (import 'ansuko/plugins/ja') extends _ of the instance it loads as a side effect, so without a single instance
    // shared's _.toHalfWidth is undefined.
    // style-spec (used by shared/style) is also deduped to the instance maplibre-gl uses (no two copies of the same version).
    dedupe: ['ansuko', '@kazamap/style', '@maplibre/maplibre-gl-style-spec'],
    alias: {
      "@_views": path.resolve(__dirname, "./src/views"),
      "@_data": path.resolve(__dirname, "./src/data"),
      "@_manager": path.resolve(__dirname, "./src/manager"),
      "@_components": path.resolve(__dirname, "./src/components"),
      "@_resources": path.resolve(__dirname, "./src/resources"),
      "@_models": path.resolve(__dirname, "./src/models"),
      "@_map": path.resolve(__dirname, "./src/map"),
      "@_locales": path.resolve(__dirname, "./src/locales"),
      "@_src": path.resolve(__dirname, "./src"),
    }
  },
  server: {
    host: '0.0.0.0',   // listen on all interfaces so browsers outside Docker can reach it
    port: 5173,
    // The dev tile-server (raster rendering) fetches fonts and sprites from http://webui:5173 (RENDER_ASSET_ORIGINS in the stack override).
    // vite rejects named hosts with 403 by default, so only the compose service name is allowed.
    allowedHosts: ['webui'],
    // shared, plugin-api, region packs (plugins; shared/plugins.gen.ts imports them by relative path) and guides (docs/guide; src/guides) are outside webui.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), path.resolve(__dirname, '../shared'), path.resolve(__dirname, '../plugin-api'), path.resolve(__dirname, '../plugins'), path.resolve(__dirname, '../docs/guide')] },
    watch: process.env.CHOKIDAR_USEPOLLING
      ? { usePolling: true, interval: 100 }
      : undefined,
    proxy: {
      // OAuth metadata (/.well-known/oauth-* at the origin root). Passed to the api with the path unchanged.
      '^/\\.well-known/oauth-': {
        target: 'http://api:3000',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://api:3000',    // resolved by the service name on the compose internal network
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
      '/tiles': {
        target: 'http://tile:3030',
        changeOrigin: true,
      },
      // Imported raster COGs (tile-server GET /cogs/<uid>/<generation>.tif). Range requests pass through.
      '/cogs': {
        target: 'http://tile:3030',
        changeOrigin: true,
      },
      // PMTiles exported without a destination (tile-server GET /pmtiles/...). Range requests pass through.
      '/pmtiles': {
        target: 'http://tile:3030',
        changeOrigin: true,
      },
      // Blank basemap PMTiles built from region master data (tile-server GET /basemaps/<id>/latest.pmtiles). Range requests pass through.
      // Under /basemaps/<pack>/ the web UI serves the pack's data/styles files (.json, .geojson), so only latest.pmtiles is proxied.
      '^/basemaps/[^/]+/latest\\.pmtiles$': {
        target: 'http://tile:3030',
        changeOrigin: true,
      },
      // Per-map image tiles (tile-server GET /maps/<public_id>/{z}/{x}/{y}.png). UI routes use /map, so they do not collide.
      '/maps/': {
        target: 'http://tile:3030',
        changeOrigin: true,
      },
    },
  },
}))
