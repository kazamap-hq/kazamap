// Region pack template (see kazamap's docs/plugins/README.md). An empty RegionPack: it loads as is, and passes judging and contract tests.
// How to build one: docs/plugins/README.md from step 5. When adding parts, add cases to test/contract.json and regenerate the contract test golden.
//
// Order to fill in (data-only parts first; only normalizers, code keys, geocoders and format readers need code):
//   scenarioGroups, scenarios (open data: publishers, and fetch and import manifests)  example: kazamap's shared/plugin/global/natural_earth.ts
//   references (reference data kinds, such as boundaries joined by code)             example: kazamap's shared/plugin/global/index.ts
//   srid (SRID table, candidates, alternative datums, datums)                       example: kazamap's plugins/all_jp/jp_crs/shared/srid.ts
//   basemaps, fonts, words, encodings
//   codeKeys, normalizers, grids, geocoders, readers (code; only when needed)        example: plugins/all_jp/jp/shared/
//
// Only the contract's types (import type ... from "kazamap-plugin-api") and files in this pack may be imported.
// No Node APIs, fetch, timers or dynamic import (it also runs in the web UI; plugin-api/check.ts rejects them)
import type { RegionPack } from "kazamap-plugin-api"

const pack: RegionPack = {}

export default pack
