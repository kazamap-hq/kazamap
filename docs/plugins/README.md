# How to build a region pack (step-by-step guide)

> The Japanese translation is in the ja_jp pack (plugins/all_jp/ja_jp/docs/plugins/README.md).

This guide describes how to build a region pack for kazamap. A region pack is the extension point for adding per-country or per-region public data, SRIDs, codes and so on to kazamap.
**It is written so that you can hand it as-is to a person or to an AI.** To ask an AI, something like this is enough:

```
Read docs/plugins/README.md in kazamap and build a region pack for Kenya (id: ke)
```

- Template: [`plugin-api/template/`](../../plugin-api/template/). Contains `kazamap-plugin.json`, an empty `RegionPack`, a contract test skeleton, CI, and `CONTRIBUTING.md`
- If you only want to distribute import scenarios, build an **import pack** instead of a region pack (see "Import packs" at the end; template: [`plugin-api/template_import/`](../../plugin-api/template_import/))
- Research table template: [research-template.md](research-template.md)
- Contract (types): [`plugin-api/index.ts`](../../plugin-api/index.ts). Description of the checker and contract tests: [`plugin-api/README.md`](../../plugin-api/README.md)
- Examples:
  - Template [`plugin-api/template/`](../../plugin-api/template/): the smallest possible shape. Start here
  - United States `us_all`: a bundle pack (`kind: "bundle"`). A separate repository, `kazamap-hq/kazamap-plugin-us`; locally it lives in `plugins/us_all/`. It splits its contents into three packs by role:
    - Region `us` (`plugins/us_all/us/`): public data scenarios, reference data, code keys, geocoder, region master, basemaps, and state subdivisions (SRID `subdivisions`)
    - Language `en_us` (`plugins/us_all/en_us/`): value parsing (MM/DD/YYYY as `en_us.date_mdy`), default text encoding (`windows-1252`), and date format candidates
    - CRS `us_crs` (`plugins/us_all/us_crs/`): SRID tables for State Plane and others, and .prj hints
  - Worldwide layer [`shared/plugin/global/`](../../shared/plugin/global/): an example of a data-only pack (Natural Earth). **Because it lives inside the core, it reads its types from `../types`.** A normal pack reads its types with `import type` from `kazamap-plugin-api`
  - Another bundle pack example: Japan `all_jp` (`kazamap-hq/kazamap-plugin-jp`; region `jp`, language `ja_jp`, CRS `jp_crs`)

## Terminology

### Pack directories

| Location | Contents |
|---|---|
| `kazamap-plugin.json` | **Manifest.** The pack's id, version, name, extent, license and maintainers (§4) |
| `shared/` | The body of the pack (definitions and code). **Both** the kazamap api (server) and webui (browser) load these same files as-is. "shared" means "shared by both". So neither Node APIs nor browser APIs are available, and the checker strictly limits how code may be written (§0 "Rules") |
| `test/` | Contract test samples (`contract.json`) and their expected output (`contract.golden.json`) (§6) |
| `data/` | Large data files: region masters (`masters/*.jsonl`), font declarations (`fonts.json`), basemap styles (`styles/`) and so on |
| `tools/` | Maintainer tools that regenerate the files in `data/` (`tools/masters/build.mts` etc.). They do not run inside kazamap; they run on the maintainer's machine. Because they run outside the checker's reach, changes to them are not accepted in pull requests from outside contributors |
| `guides/` | Translations of the user guide (language packs only; §5.4) |
| `docs/` | Research tables (`research.md`) and the like. kazamap does not read them |

### On the kazamap side

| Term | Meaning |
|---|---|
| Core | kazamap itself (api, webui, tile-server, shared). The side that loads packs |
| Contract | The agreement (types and constants) between the core and packs. [`plugin-api/index.ts`](../../plugin-api/index.ts) (npm name `kazamap-plugin-api`). These types are the only thing a pack may import |
| Checker | `plugin-api/check.ts`. Mechanically checks whether a pack follows the "Rules", and reports failures and things a person should look at |
| Allowlist | The list of constructs the checker accepts. Any function, syntax or SQL not on the list fails (it is not a denylist) |
| Escape-hatch candidates | Code patterns the checker does not fail but a person should look at (`a[k]`, regular expressions built at runtime, etc.). The checker lists them |
| Contract test | A test that runs samples through the pack's definitions and checks that the result matches the expected output (golden). It is run by `plugin-api/harness/run.ts` (**the harness**) |
| golden | The expected-output file. `--update` writes the current output into it. A golden is only "the current output", so a person must read its contents |
| `gen.mjs` / `plugins.gen.ts` | `plugin-api/gen.mjs` collects the packs in `plugins/` and generates `shared/plugins.gen.ts`, the list the core loads (run it before building). To build without any pack, use `KAZAMAP_PLUGINS=none` |
| `regions` in `app.yaml` | The kazamap setting that lists the ids of the country or region packs to use. What you choose under "Countries and regions" in the setup screen goes here |

### Pack contents

| Term | Meaning |
|---|---|
| Pack kind | Region (`region`), language (`language`), CRS (`crs`), import (`import`), bundle (`bundle`). A bundle only lists the packs inside it (`us_all`) |
| Scenario | The definition of how to fetch and import one public dataset (§5.1). Shown as one row in the public data list in the UI |
| Publisher | The organization a group of scenarios belongs to (`scenarioGroups`). The first level of the list |
| Reference data | Tables such as boundaries that other data is joined to by code (§5.2) |
| Code key | A definition that turns values such as administrative area codes or postal codes into a joinable form (a key) (§5.5). It has two forms: a JS version and a PG expression |
| code_join | An import that joins a table's code column to the boundaries in reference data and puts it on a map |
| Normalizer | How a value is read (MM/DD/YYYY dates to year-month-day, stripping thousands separators, etc.). It has two forms: a JS version and a DuckDB macro |
| Grid | A definition that builds a rectangular area from a code, such as a mesh code |
| Geocoder | A definition that looks up coordinates from an address |
| Reader | A definition that reads a file format specific to that country or region |
| Scope | Splits how a scenario is fetched, e.g. by state or province (`scopes`). The user picks it in the UI |
| SRID / datum | An SRID is the number of a coordinate reference system (EPSG). A datum is the earth model and reference it is based on (NAD83, ETRS89, etc.) |
| Template (SQL) | An SQL expression with `{value}` written once where the value goes. The core substitutes the value expression for `{value}` |
| Region master | A table of names, parents, validity periods and extents for states, counties, municipalities and so on (`data/masters/`). Built by `tools/` |
| Basemap / font | The background map tiles and the typeface for map labels (a fontstack is the name of a font set) |
| Word dictionary | Words for total rows, note rows and column names (`words`) |

### On the review side

| Term | Meaning |
|---|---|
| Official pack | A pack in the kazamap organization whose reviewed versions get a signature. All others are **community packs** |
| Maintainer | A person listed in `maintainers` in `kazamap-plugin.json`. Merges pull requests for that pack |
| Core reviewer | A person on the kazamap core side who reviews security. Reviews changes at L2 and above |
| Level (L0–L4) | The risk level of a change. L0 docs and tests / L1 data / L2 adding declarations / L3 code / L4 privileged. The level decides who reviews (§7 and the template's `CONTRIBUTING.md`) |
| Snapshot | The list of contents the checker builds by loading a pack. `--base` compares the snapshots of the previous and current versions |
| Signature | A mark kazamap attaches to the contents of a version that passed official review (`kazamap-plugin.sig`, attached to official pack releases). An unsigned pack is loaded only when the administrator names it in `KAZAMAP_PLUGINS_UNSIGNED`, and the UI shows it as "unreviewed" (until the official key exists, every pack is loaded as unreviewed) |

## 0. Things to know first

### What goes into a pack and what does not

| Goes into a pack (data interpretation that differs by country or region) | Does not go into a pack |
|---|---|
| Fetch and import definitions for public data from that country's or region's agencies (boundaries, statistical areas, place names, etc.) | **Anything in the worldwide layer** (Natural Earth countries, states and cities belong to the core's `global`; do not define them again in a pack) |
| SRID tables (local datums, UTM zones, national or regional grid systems) and how to read .prj names | UI text (owned by `webui/src/locales/`; languages are not made into packs) |
| Code keys (administrative area codes, postal codes) and the kinds of reference data they join to | webui UI components (React; core components render from data) |
| Basemaps, fonts, word dictionaries (total rows, note rows, column names), default text encodings | Anything that creates PG functions, triggers or tables (principles 1 and 2) |

- The boundary between packs and locales is **"interpreting data belongs to the region, presenting to people belongs to the locale"**. For things that span both, such as how dates are written, the pack owns the rules for reading values and the locale owns the display format
- Packs should **stay data-only** as a rule. Scenarios, reference data kinds, SRID tables, basemaps and word dictionaries can be written as data. Code is needed only for normalizers, code keys, geocoders and format readers. These involve SQL, so **human review is mandatory**
- **Keep the first version small**: start with boundary scenarios (and reference data) plus the SRID table. Add normalizers and geocoders once real data that needs them shows up

### Rules (the checker `plugin-api/check.ts` fails these)

- A pack may import only `import type … from "kazamap-plugin-api"` (types only) and files inside the pack. It has no npm dependencies and no `dependencies` in `package.json`
- Code in `shared/` may use **only allowed globals and syntax** (`GLOBALS` in `plugin-api/check_code.ts`: `Math`, `JSON`, `Number`, `String`, `Object.keys` etc., `Map`, `Set`, `RegExp`, `Date`, `TextDecoder`, typed arrays, etc.). Node APIs, `fetch`, `document`, timers, `eval`, `Function`, dynamic `import()`, `import.meta` and `process` are not available (because the same code also runs in the webui browser)
  - Code must be deterministic: do not use `Math.random()`, `Date.now()` or `new Date()` without arguments
  - Use globals in the form `Math.floor(x)` and `new Map()`. Do not alias or reassign them (`[...].map(Number)` and `.filter(Boolean)` are fine)
  - Do not use properties such as `constructor`, `__proto__` or `prototype`. Use `this` only inside class methods. Do not use `declare`, `namespace` or tagged templates (`String.raw` is fine)
  - Files must be `.ts` modules (with an import or export). Identifiers must be ASCII only. Do not include bidirectional control characters or zero-width characters. `*.gen.ts` files may contain only const literals
  - `a[k]` lookups with a `string` key, regular expressions built from expressions, and regular expressions at risk of ReDoS do not fail the checker but appear under "Possible escape routes" in the "Needs human review" list. Writing them in a guarded form with `Map` or `Object.hasOwn` removes them from the list
- IDs start with `<pack id>.` (`ke.knbs.counties`). This applies to scenarios, publishers, reference data kinds, code keys, normalizers, grids, readers, geocoders and precision levels. Basemap, font and SRID datum (`datums`) ids do not get the prefix (`usgs_topo`, `nad83`). DuckDB macro names start with `kz_<pack id>_`
- SQL (normalizers, grid macros, PG expressions for code keys) may contain **only expressions and macros**. You cannot write `;`, comments, statements, `FROM` tables, or functions that read files
- Fetch hosts are written statically in the manifest (`acquire.hosts`). You cannot write `{…}` in the host part of a URL template. The permission applies only to fetching for that scenario (and its redirect targets); it does not extend to other scenarios or to URL imports. For shared hosts used by many owners, such as `storage.googleapis.com` (path-style buckets etc.), the host check lets any owner through, so pin the owner (bucket) in the path of the URL template. Reviewers look at the beginning of the template path
- Put a `LICENSE` in the pack. Official packs need `maintainers` (checked with `--official`). Include contract test samples (`test/contract.json`) and the golden (`test/contract.golden.json`)

### What not to do during research

- Do not log in, create accounts, obtain API keys, submit forms, or agree to terms of use. If the data requires any of these, write "registration required" in the research table and stop there
- Do not download the data itself. Check URLs with HEAD; for zips, read only the central directory at the end with Range; for .prj, .cpg and .dbf, read only the first few KB to 1 MB. Ask a person before any large download
- Do not write unconfirmed things as if they were confirmed. **Write "unconfirmed"** (AI makes plausible mistakes: SRID numbers, check digits, URL shapes, license names)

## 1. Read primary sources

1. List the national or regional statistics office, surveying agency, mapping agency and open data portal. If the country's or region's agencies do not publish GIS data, look at HDX (OCHA) COD-AB and geoBoundaries (licenses differ per dataset)
2. Read the distribution page and the terms page with `curl -sL`. Check download URLs with `curl -sIL` for a 200 response and `Content-Length`. Also record the redirect target hosts (needed for `acquire.hosts`)
3. For zips, look at the directory. Fetch the end with `curl -sr -65536 <url>` and read the central directory, or download it if it is small enough to pass to `unzip -l`. Record the file names inside, folders, `.prj` (datum → SRID), `.cpg` (text encoding), and DBF column names and types
4. Confirm the license from **the text of the terms**. Do not decide based only on an "Open Data" heading on the page. Read the required attribution wording, whether commercial use is allowed, whether modification is allowed, redistribution conditions, and how use outside the country or region is treated
5. Record the version (year, date) and where the version appears: URL, file name or column names. A pack **holds only the latest version** (no old versions; to move to a new version, update the definitions)
   - On portals (udata such as data.public.lu, CKAN, etc.), direct resource links often contain dates and change per version, while a **stable URL** (`/datasets/r/<id>` etc.) redirects to the current version. Write the stable URL in the pack, not the direct link. Add the redirect target host to `acquire.hosts` too. In this case `version` is "the version on the day you checked", so note in `hint` or the research table that the contents will move ahead
6. For boundary data, confirm **the boundary policy** (de facto control, the country's or region's own claim, whether disputed areas are included)

## 2. Put the research in a table

Copy [research-template.md](research-template.md) and write it to `docs/research.md` in the pack's repository. Copy it after copying the template in step 3, with `mkdir -p plugins/<id>/docs && cp docs/plugins/research-template.md plugins/<id>/docs/research.md`.

- First, tabulate the "common pitfalls": no EPSG in .prj, text encoding, leading zeros in codes, column names truncated to 10 characters, the order in which versions are released, the size of a single file. Anything that affects import behavior shows up here
- For each dataset: entry point, latest version, URL shape, contents (directory listing), SRID, text encoding, columns, size, license, attribution wording, boundary policy
- At the end: "priority for turning into scenarios" (boundaries that can be joined by code come first; they become code_join reference data) and "unconfirmed items"

## 3. Copy the template

```bash
cp -R plugin-api/template plugins/<id>
```

- `<id>` must match `^[a-z][a-z0-9_]{0,31}$`. For a country or region, use the lowercase ISO 3166-1 alpha-2 code. `global` is not allowed. It must match the directory name
- Replace `template` in the template with `<id>`: `id` in `kazamap-plugin.json`, and `<id>` in `README.md` and `CONTRIBUTING.md`. `pack` in `test/contract.golden.json` is rewritten by `--update` in step 7
- The template's placeholder values (`Your Name` in `maintainers`, the worldwide `bbox`) fail the `--official` check. Always fix them
- To make it a separate repository, run `git init` in the copied directory (kazamap's `.gitignore` excludes `plugins/*` from git)

## 4. Manifest (`kazamap-plugin.json`)

| Field | How to write it |
|---|---|
| `id` / `apiVersion` | The directory name, and `1` (`PLUGIN_API_VERSION`) |
| `version` | The pack version (semver) |
| `kind` | The pack kind: `region` (default; region), `language` (language: text encodings, word dictionary, value parsing, guide translations), `crs` (CRS: SRID tables), `import` (import only), `bundle` (bundle: just lists the packs inside in `packs: [{ "path" }]`). When building a pack for a country or region whose language or CRS is not yet in kazamap, make them separate packs from the region pack (as us_all bundles us, en_us and us_crs) |
| `rank` | Optional. Sort order (smaller comes first; default 0). When another pack also has the same SRID number, datum, text encoding, basemap or font id, the earlier pack wins |
| `name` | Locale → country or region name (`{ "en_US": "Kenya", "ja_JP": "ケニア" }`). kazamap locales are `ja_JP` and `en_US` |
| `bbox` | `[west, south, east, north]` (4326). Only region and CRS packs have it (language packs do not). Write **the extent of the country or region** (the author decides whether to include overseas territories and islands). If it crosses the antimeridian, west > east (RFC 7946). kazamap uses this extent for SRID scoring and lat/lon guessing |
| `license` | The license of the pack's code (SPDX). Data licenses are written per scenario |
| `maintainers` | `[{ "name", "github" }]`. Required for official packs. List **people who can verify facts about that country or region**. When an AI builds the pack it cannot know who, so leave the template placeholder and mention it in the report (the checker fails it, so the pack does not become official until a person fills it in) |
| `recommended` | Defaults when the country or region is chosen in setup: `locale` (one kazamap has), `basemap`, `font` (pack or core id), `view` (initial map extent; write it when bbox is too wide or crosses the antimeridian) |

## 5. Fill in the parts (`shared/`)

Add parts to the `RegionPack` in `shared/index.ts`. Split files by part (`scenarios.ts`, `references.ts`, `srid.ts`). All types are in [`plugin-api/index.ts`](../../plugin-api/index.ts), and the JSDoc on each field is the specification.

### 5.1 Public data (`scenarioGroups`, `scenarios`)

Examples: [`shared/plugin/global/natural_earth.ts`](../../shared/plugin/global/natural_earth.ts) (one worldwide file, scopes that filter rows), `plugins/us_all/us/shared/scenarios.ts` (per-state files, value lists and patterns)

- `scenarioGroups`: publishers. Shown at the first level of the public data screen. `{ id: "<id>.<agency>", label }`
- Required fields of `ScenarioDef`: `id`, `group`, `title`, `publisher`, `version`, `licenseClass`, `license`, `attribution`, `homepage`
  - `licenseClass`: one of `public_domain`, `open` (CC BY, ODbL, etc.), `commercial_ok`, `noncommercial`, `partial`, `usage_dependent`. When in doubt, choose the stricter one
  - `license`: a summary of the terms in English. Do not drop conditions or prohibitions
  - `attribution`: the attribution wording the terms require. If the terms do not specify one, "Source: <agency>, <dataset name> <version>"
  - `boundaryPolicy`: always write it for boundary data (de facto control, the country's or region's own claim, etc.; §1 item 6)
- `acquire` (automatic fetch):
  - `hosts`: host names only (including redirect targets). `files`: `{ url, entry }` (`entry` is the file to read inside the zip). URLs must be https with a fixed host
    - For Shapefiles, `entry` can contain `*`. kazamap imports every matching .shp (`d/shp_file/*.shp`; for archives split into files whose names cannot be listed). `*` also crosses `/`. It cannot be used for location references (`part`)
  - Scopes (`scopes`): for per-state or per-province files, write `values` (a fixed list) or `pattern` (a regular expression for the whole value), and write `each: "<scope id>"` and `ifEmpty: "all"` in `files`. To filter rows of a single file, write `rows: { column }`
    - For URL parts that cannot be derived from the value (publisher IDs, lowercase codes, etc.), write `parts: { name: value }` per value and write `{<scope id>.<name>}` in the template. Every value of the scope must have that name. Part values cannot contain `/`
    - A non-each scope where exactly one value must be chosen (`required: true`, `max: 1`, fixed list) can also be written as `{<scope id>}` in the template (e.g. the year of per-year files)
    - For values with no geographic meaning (tile numbers etc.), write a `bbox` per value (lon/lat `[west, south, east, north]`; west > east crosses the antimeridian). If the scope's values have bboxes, users can pick them from a map in the public data screen
    - For large fixed lists (more than a few hundred entries, tile lists, etc.), write `list: { data: "data/<name>.json" }` instead of `values` and put the list (an array of the same shape as `values`) in the pack's `data/`. The list is not included in the webui bundle; the kazamap api reads it and runs the same checks as for `values` (if it cannot be read, the pack is not loaded). The UI fetches the list from the api. Example: building footprints in the worldwide layer (`shared/plugin/global/buildings.ts`; the worldwide layer's list is in `shared/plugin/global/scope_data.ts`)
  - `approxBytes`: the HEAD `Content-Length` (the total when every scope value is selected). kazamap's default limit is 1 GiB (`import.max_upload_bytes`). If it exceeds that, split by scope
- `raster` (initial values for a raster import; instead of `plan`): `{ format: "geotiff", fileImportable }` (`srid` and `resampling` can also be set). kazamap builds a COG for the map. One import takes one file, so `files` has one entry and an `each` scope must be `required: true`, `max: 1`. Example: WorldPop in the worldwide layer (`shared/plugin/global/worldpop.ts`)
- `plan` (initial import settings):
  - `format`: `shapefile`, `geojson`, `gpkg`, `filegdb`, `csv`, etc. (`shared/ingest/duckdb_types.ts`)
  - `columns`: original column name → lowercase name and type. Code columns should be `text`. Normalizers applied to values go in `normalize` (the core's `half_width`, `hyphen`, `number`, or an id from this pack's `normalizers`). Example: ACS and GNIS in us (`plugins/us_all/us/shared/scenarios.ts`)
    - The `only` field of a file template lets you vary the URL and inner names per scope value (e.g. when the version year differs per value)
    - If `columns` is omitted, kazamap imports the original columns with their names and types as-is (for many columns, or columns that differ per file). To lowercase letters, write `column_case: "lower"` (`L01_001` → `l01_001`; uppercase names need quoting in SQL). It cannot be omitted for reference data (`provides`) or `dissolve`
  - `geometry`: `{ type: "native", column: "geom", srid }`. For coordinate columns in CSV, `{ type: "xy", x, y, srid, column }`. With no geometry, `{ type: "none" }`. Decide `srid` from the .prj
  - `defaultTable`, `fileImportable`, `indexes`
  - `transform`: `{ sql }`. A single DuckDB SELECT statement that refers to the read result as `source`. Use it to expand one row into several, add columns, or drop rows. Write `columns` and `geometry` in terms of the transform's output column names. Leave value parsing to `normalize` in `columns`. At import time kazamap applies the same checks to it as to a user's transform. Example: ADDRFEAT in us (expands into left and right rows)
- For a distribution with several layers in one zip, make one scenario per layer and write the same URL with a different `entry` (fetching happens per scenario)
- For data that cannot be fetched automatically (requires login or a survey), write `guide` (instructions for downloading by hand) instead of `acquire`:
  - `url` (the publisher's entry point, https), `steps` (numbered steps, detailed down to button names, items to select and the file name that gets downloaded), `file` (the file to hand over), `notes` (caveats)
  - If login is required, also write `registration` (`url`, `summary` = the heading of the collapsible section, `steps`, `notes`; used together with `guide`)
  - http(s) URLs in the text become links in the UI. Reading the downloaded file is left to the core's detection, so `plan` is optional. Example: `shared/guides.ts` in jp inside all_jp
- `notices`: notes that should reach end users, separate from the license class (an obligation to explain the nature of the data, surveying laws, cannot be used as legal grounds, etc.). The UI shows them prominently when the user selects the scenario
- `columnLabels`: display names for columns in the table view (column name after import → text). The UI shows the display name as the header with the column name in small text below it
  - Columns without one use `label` from `columnPreset`. A trailing parenthetical in `label` is treated as an explanation and dropped from the header. Do not put words in parentheses if dropping them would make the label identical to another column's or if they are needed to tell columns apart. Do not put units in parentheses; write them in `unit`. If there is no `label` either, only the column name is shown
  - For columns inside `columnGroups`, write short text that does not repeat the upper row
- `columnGroups`: makes the column headers in the table view two rows (a list of `{ label, columns }`; `columns` are column names after import). Use it for tables where the same items repeat per category or year. Only columns adjacent in the table are grouped (column order does not change; the lower row keeps the column names)
- `detect`: conditions (column names, presence of geometry, regular expressions on values) for kazamap to match this scenario when a user hands over the same file manually. If there are layers with similar columns, distinguish them by things like the number of digits in values
- `provides: { reference: "<id>.<kind>" }`: write it when this scenario produces reference data (5.2 below)

### 5.2 Reference data kinds (`references`)

Examples: `global.country` in [`shared/plugin/global/index.ts`](../../shared/plugin/global/index.ts), `plugins/us_all/us/shared/references.ts`

- The shape is `{ id, label, use: "boundary", columns: { code: "<code column>", geometry: "geom" } }`. For column names, use the `name` from the scenario's `plan.columns` (for geometry, `plan.geometry.column`). The checker fails it if they do not match
- `use` is one of `boundary` (code → polygon), `code_map` (code → another code; postal code → municipality), `geocode` (geocoder dictionary)
- `sameTableAs: "<id>.<kind>"`: write it when using the same table as another kind (e.g. using a boundary table as the coarse level of a geocoder; example: `us.zcta_point` in us)
  - If app.yaml has no key for this kind, kazamap uses the other kind's table, and the scenario to import is the other kind's
  - Conditions: the columns must be in the other scenario's `plan.columns`, and the other kind must not have `sameTableAs`. This kind cannot be a `provides` target
- To use reference data with code_join (a table's code column → boundary), you need a code key (5.5; code). A data-only pack can stop at reference data and add the code key in a later version

### 5.3 SRID (`srid`)

Examples: `plugins/us_all/us_crs/shared/srid.ts` (tables), `plugins/us_all/us/shared/srid.ts` (subdivisions and locateReference only)

- Put the tables (`srids`, `candidates`, `datumVariants`, `datums`, `datumGroups`, `hints`, `ai`) in the CRS pack, and the subdivisions (`subdivisions`) and `locateReference` in the region pack. You may also write everything in a single region pack
- `srids`: the SRIDs used in that country or region (geographic, UTM zones, national or regional grid systems). Fields: `kind`, `datum` (an id from `datums`; WGS84 is the core's `wgs84`), `zone`, `label`, `bbox` (EPSG area of use)
- `candidates`: the candidates kazamap scores (chosen from `srids`; `swap` is for swapped lat/lon or survey data where X = north)
- `datumVariants`: other datums that land on the same position. `datums`: list newest first and write `factor`
- `datums[].shortLabel`, `datums[].hint`, `datumGroups` (optional): what appears in the "Datum" dropdown above the SRID candidates on the import map
  - Group datums whose transformation results are nearly identical and whose difference is hard for users to tell into one entry with `datumGroups`. Within a group, switch with `shortLabel` ("2011")
  - `hint` is a one-liner for people who do not know (what kind of data uses that datum, how to choose when unsure)
  - Datums not in a group appear one by one (jp_crs in all_jp: the 2011/2000 of "JGD" and the old "Tokyo datum")
- **Confirm SRID numbers with EPSG** (check that the name and area match on `https://epsg.io/<number>` or with `projinfo EPSG:<number>`). The contract test fails numbers PROJ cannot resolve
- **Watch the axis order**: some SRIDs are defined in EPSG in north/east order (in the WKT2 from `projinfo EPSG:<number>`, the first `AXIS` is northing; LUREF 2169 and many countries' and regions' TM systems)
  - `cs2cs` treats both input and output in EPSG axis order (for 4326, latitude then longitude). Copying its output as-is swaps x and y
  - Generate sample points with `gdaltransform -s_srs EPSG:4326 -t_srs EPSG:<number>` (always outputs east, north). In kazamap samples, `x` is **always east** and `y` is north
  - If some data conventionally writes values in north/east order, also add a candidate with `swap: true` to `candidates`
- The core table contains only WGS84 (4326) and Web Mercator (3857). Datums spanning several countries or regions (ETRS89 4258 and 258xx, WGS84 UTM 326xx) are currently held by each country or region pack that uses them (overlap is fine)
- When a `.prj` has no EPSG and only an ESRI name, map it to an SRID or system with `hints` (a function). Since it is a function it counts as code, and needs samples

### 5.4 Basemaps, fonts, word dictionaries, text encodings

- `basemaps`: tiles from that country's or region's agencies (`{ id, label, type: "raster", tiles, tileSize, maxzoom, attribution }`; example: `usgs_topo` in us). **`attribution` is required.** Check the tile terms of use. Do not get the `{z}/{y}/{x}` order wrong when copying
  - Put your own vector styles in `data/styles/<name>.json` (MapLibre style JSON; any GeoJSON it reads is `.geojson`) and define them as `{ type: "style", url: "/basemaps/<pack id>/<name>.json" }`. The webui build copies only those that pass the checks to `/basemaps/<pack id>/` on the same origin (example: `data/styles` in jp inside all_jp)
  - Everything a style fetches (source, glyphs, sprite, and any string that looks like a URL, including inside expressions) must be `https://` (`pmtiles://https://` is fine; IP addresses and localhost are not) or a file in the same pack's `data/styles`. image and video sources cannot be used. A person reviews the hosts; in diff mode a new host is L2
  - `tone`: map brightness (`"dark"` dark / `"light"` light / `"imagery"` imagery; default light). Always set it for imagery and dark maps. Preview and selection highlight colors are drawn with kazamap's defaults for each tone
  - `colors`: optional (`{ active?, palette?, halo?, fill_opacity? }`; colors are `#rrggbb`, `palette` has 2–10 colors, `fill_opacity` is 0–1). Write it only for maps where the tone's defaults are hard to see (leaving it out is the norm)
- `fonts`: typefaces for that country's or region's script (Noto etc.). Declare the originals in `data/fonts.json` (example: `data/fonts.json` in jp inside all_jp)
  - `sources`: fontstack, a version-pinned URL (.otf / .ttf; for a .zip of prebuilt pbf, also the inner directory `dir`), sha256
  - `license`: SPDX identifier, URL of the full text, sha256
  - Fetching and pbf generation are done by the core's `webui/fonts/build_all.sh`. Packs do not contain shell scripts
- `words`: total rows (`totalRow`), note rows (`noteRowPatterns`), minus signs, code column names (`codeColumn`), coordinate column names (`axis`). Words of the language go in the language pack. Column names that follow regional conventions (`geoid`, `intptlon`, etc. in us) go in the region pack
- `encodings`: defaults when the file cannot be read as UTF-8 (Shapefiles without `.cpg`, old CSVs; `windows-1252`, `cp932`, etc.). Example: `windows-1252` in en_us
- Guide translations (optional): translate the core user guide (English; `docs/guide/<id>.md`) into the language and put it in `guides/<locale>/<id>.md`. When the UI language is that locale, the UI opens the translation (`guides/ja_JP/existing-db.md` in ja_jp; put it in the language pack)
  - **Keep section numbers (such as "3.2" at the start of headings) identical to the English version**, because UI links jump by number
  - Raw HTML is shown as text. Relative links become plain text

### 5.5 Code (only when needed; human review mandatory)

Examples: `plugins/us_all/us/shared/code_keys.ts`, `normalize.ts`, `street.ts`, `geocoder.ts`, `plugins/us_all/en_us/shared/normalize.ts` (MM/DD/YYYY). For grids and readers, see `mesh.ts` and `fgd.ts` in jp inside all_jp

- `codeKeys`: code value → key (JS `normalize`), plus a **PG expression template** that does the same (`keySql`), `looksLike`, and `reference`. The contract test compares whether JS and PG return the same key
- `normalizers`, `grids`: a JS version, a **DuckDB macro** (`CREATE OR REPLACE TEMP MACRO kz_<id>_…(args) AS expr`), and an expression template (`sql`). The contract test compares whether they give the same result
- Write SQL as string templates, not functions. Write `{value}` exactly once where the value expression goes (e.g. `"kz_us_street_name({value})"`)
  - Only functions and syntax on the allowlist in `plugin-api/sql_allow.ts` can be used (tables, table functions and functions that read settings cannot). `check.ts` checks this on the syntax tree. If you need another function, ask the core via an issue
  - Core macros (`kz_half_width`, `kz_hyphen`, `kz_number`, the worldwide layer's `kz_global_…`) can also be called
  - The api also applies the same checks to code keys' `keySql` at startup and does not load packs that fail
- Write definitions (normalizers, code keys, grids) as object literals. Prototype methods of class instances are not copied when loading
- `geocoders`: address parsing (JS) and a declaration of the levels used to look up coordinates. The core builds the SQL
  - Level points are `first` (one row), `centroid` (centroid of matching rows), `surface` (a point inside the area of one row; a coarse level pointing at boundary polygons), `range` (interpolation along an address range)
  - `references` can list reference data to import (`{ kind, required }`) as well as region masters (`{ master, levels, required }`). A master exists without the user importing anything, so placing it first (required) lets lookups reach the coarse levels even with nothing imported. Master levels support only `point: "first"` (representative point), and the `match` columns are `code` and `extra.<key>`. Example: `shared/geocoder.ts` in us
  - Geocoders whose parsing does not need reference data rows omit `dictionary` (and do not write `dictionary` in the contract test samples either)
  - For matched addresses (the level's `address`), besides parsed fields (`{ field }`) and strings, you can also write columns of the matched reference data row (`{ column: "<role>" }`). Use this to show the original name rather than the normalized field (street names in us). Not available for master levels
  - `missingHints` (`{ field, hint }`): for addresses where parsing left that field empty, the import screen's sample matching shows a count and guidance (addresses without a ZIP in us)
- `readers`: readers for file formats specific to that country or region

## 6. Write contract tests (`test/contract.json`)

The shape is in [`plugin-api/harness/cases.ts`](../../plugin-api/harness/cases.ts). **For every definition you add, add one sample** (the harness fails if there is none).

| Part | Sample | What to check |
|---|---|---|
| `scenarios` | `{ "<scenario id>": { "scopes": [{}, { "<scope>": ["value"] }], "files": [...] } }` | If there is `acquire`, `scopes` (`{}` with no scope selected, a selection, **invalid values**). If there is `detect`, `files` (columns that match and columns that do not) |
| `srid` | `{ "points": [{ "srid", "x", "y", "lon", "lat" }], "hints": [...] }` | For each SRID, one point inside the country or region (the capital, etc.). **Always write `lon` and `lat` (the expected position)**: in a small country or region, swapped x and y may still fall inside the bbox, so the bbox alone cannot catch the swap. `hints` is needed only when `srid.hints` (a function) is defined |
| `codeKeys` / `normalizers` / `grids` | `{ "values": [...], "columns": [...] }` | Valid values, values with the leading zero dropped, empty, `null`, invalid values. For column samples, include ones that match and ones that do not |
| `words` | `{ "rows": [[...]] }` | Normal rows, total rows, note rows. Required if the pack has `words` (even just `codeColumn`) |

- **Always include invalid-value samples**, to see whether scope value patterns and code check digits reject what they should. For scenarios without scopes, include a sample that passes a nonexistent scope (`{ "state": ["01"] }` → `not_applicable`)
- After generating the golden (`test/contract.golden.json`), **read its contents**: do the expanded URLs, scope check results and keys match the research table? In particular, compare each `entry` in `downloads` character by character with the zip directory listing (neither the checker nor the harness catches spelling mistakes). A golden is only "the current output"

## 7. Run the checker and contract tests

Run the commands in kazamap's `api` (DuckDB and PG are the api's; run `npm ci` first).

```bash
cd api && npx tsx ../plugin-api/check.ts ../plugins/<id> --official
```

```bash
cd api && npx tsx ../plugin-api/harness/run.ts ../plugins/<id> --update
```

```bash
cd api && npx tsx ../plugin-api/harness/run.ts ../plugins/<id>
```

```bash
cd api && npm run plugin:typecheck && KAZAMAP_PLUGINS=<id> node ../plugin-api/gen.mjs && npx tsc --noEmit -p .
```

- `check.ts`: checks the "Rules" in §0. It also lists what a person must read under "Needs human review" (SQL, fetch hosts, boundary lines)
- `harness/run.ts`: write the golden with `--update`, then run again without `--update` and confirm it passes. If the pack has code keys, it connects to PG (`KAZAMAP_CONTRACT_PG_URL`) and compares against the JS results
- Type check: checks that the pack's types match the contract. Put this pack into `shared/plugins.gen.ts` with `gen.mjs`, then run the api's `tsc`. If the pack lives outside `plugins/`, use `node ../plugin-api/gen.mjs --plugins <parent directory of the pack>`. When done, restore it with `node ../plugin-api/gen.mjs`
- **Check fetch URLs with HEAD**: run a few of the golden's `downloads` URLs (scope edges, everything selected) through `curl -sIL` and see that they return 200. The harness does not fetch

### Review the diff against the previous version (`--base`)

When modifying an existing pack, pass the previous version to `--base`. `check.ts` compares the snapshots of the previous and current versions and reports only what changed, together with the risk level (L0–L4). The level labels (`risk/L0`–`risk/L4`) the pack repository's CI attaches to pull requests are decided by the same check (levels, and who reviews at each level, are in the template's `CONTRIBUTING.md`).

```bash
cd api && npx tsx ../plugin-api/check.ts ../plugins/<id> --official --base origin/main
```

- Pass `--base` a git ref of the pack (`origin/main`, `HEAD~1`, a tag) or a directory containing the previous version of the pack. Given a ref, `check.ts` extracts the previous version into a temporary directory with `git archive` and reads it. It works whether the pack is at the root of a git repository (a pack repository) or is one directory inside a repository (`plugins/us_all/us`)
- When submitting from a fork, add the upstream repository as a remote, `git fetch`, and pass its `main` (`--base upstream/main`). CI also compares against the `main` the pull request targets
- If the previous version does not have the pack, everything is reported as "added" (a new pack)
- If the previous version cannot be read (e.g. right after the core contract changed) or fails the code checks, the whole change is L4 and the full listing is printed
- To also see the full listing, add `--full`. Adding `--json <file>` writes the level, the changes and the current snapshot as JSON (used by CI)
- Changes at L4 (code outside `shared/` and `test/`, anything that runs in build and CI, tool configuration, `apiVersion` / `kind` / `packs` in `kazamap-plugin.json`, etc.) are not accepted in pull requests from outside contributors. Ask them to write an issue, and a maintainer makes the change

## 8. Check in the UI (optional; when a person looks)

- Put the pack in `plugins/<id>` of a local kazamap and add `<id>` to `regions` in `app.yaml` (it can also be chosen under "Countries and regions" in setup)
- Check that the scenarios appear in the public data screen, that you can choose scopes and import, that the data appears on the map, and that the SRIDs appear as candidates

## 9. Publish

- `README.md`: write a table of what the pack contains, usage, how to verify, and the license (rewrite the template README)
- `CONTRIBUTING.md`: replace `<id>` in the template's file. Add a translation into the local language if needed
- To make it an official pack, write a **review request** in the pull request: fetch hosts, SQL expressions (if any), boundary policy, and the license class decisions. These are not merged on the strength of the AI checker alone
- For a pull request modifying an existing official pack, paste the `--base` result from §7 (level and changes) into the description. Also note where you read each fact (agency page, specification). Sign off your commits (`git commit -s`)
- In pack repositories, everyone including maintainers submits pull requests from forks (branches and tags cannot be created in the repository, so the level check cannot be faked). At L2 or above, the pull request cannot be merged until a core reviewer approves the latest commit (pushing again resets the approval)
- Official signature: a maintainer bumps `version` in `kazamap-plugin.json` (requires core reviewer approval), and once that lands in `main`, CI attaches the signature `kazamap-plugin.sig` to release `v<version>`. Do not commit the signature. Flow and setup: [plugin-api/ci/README.md](../../plugin-api/ci/README.md)
- Publish the research table (`docs/research.md`) too. Publisher pages, URLs and terms change; when they do, update the table and the definitions

## Definition of done (checklist)

- [ ] There is a research table (anything not confirmed is marked "unconfirmed")
- [ ] `id`, `name`, `bbox`, `license`, `maintainers` and `recommended` in `kazamap-plugin.json` are filled in
- [ ] Each scenario has `license`, `attribution`, `homepage`, `version` and `licenseClass`, and boundary scenarios have `boundaryPolicy`
- [ ] Fetch URLs were checked with HEAD (`approxBytes` is the HEAD value)
- [ ] SRID numbers and axis order were confirmed with EPSG. Transformation samples include `lon` and `lat`
- [ ] `check.ts --official` reports "failures: none" (if the maintainers are unknown and left as placeholders, note in the report that only that fails)
- [ ] For a modified pack, the level and changes from `check.ts --base` were reviewed
- [ ] `harness/run.ts` prints `ok`. The golden's contents were read
- [ ] `plugin:typecheck` and the api's `tsc` pass
- [ ] Nothing already in the worldwide layer (`global`) is defined again
- [ ] `template` and `<id>` in `README.md` and `CONTRIBUTING.md` were replaced

## Import packs (`kind: "import"`)

A pack with no region that distributes only import scenarios (declarations that import a known file in a known way). Use it when you want to share how to read a particular publisher's data, or when your organization imports files of the same shape repeatedly.

- Template: [`plugin-api/template_import/`](../../plugin-api/template_import/) (one sample scenario, a `detect` sample, CI). Copy it with `cp -R plugin-api/template_import plugins/<id>` and replace `template_import` with `<id>`
- **The only fields allowed are `scenarioGroups`, `scenarios`, `references` and `texts`.** If any other field (`normalizers`, `codeKeys`, `grids`, `readers`, `geocoders`, `basemaps`, `srid`, etc.) is present, that pack alone is not loaded at startup. Build parts that carry code in a region pack (because of how trust is handled: they need human review)
- Do not write `bbox` in the manifest (if present, the pack is not loaded). Do not list it in `regions` either. It is active if it is in the build (inside a bundle, it follows the region pack of the same bundle)
- Scenarios have the same shape as §5.1 for region packs. Take the JSON exported from a scenario saved with "Save as scenario" in the import screen (user guide `docs/guide/import-scenarios.md` §5), copy its `plan` and `seriesRules` as-is, and fill in the empty publisher, license, attribution, version and `homepage`, and you have a pack scenario
- Column normalizers (`normalize`) can only be core ones (import packs cannot have value parsing). For joining coordinates by code or geocoding, name the code key or geocoder id of a region pack (in a build without that region pack, the Plan does not pass)
- `acquire` (automatic fetch) can also be written. As with region packs, fetch hosts are reviewed by a person through the checker (§7), and the same runtime safeguards also apply
- Verification is the same as for region packs (§6, §7). If you write `detect`, add samples of matching and non-matching files to `test/contract.json`
- Definition of done for import packs: the checklist above, excluding the items about `bbox`, `recommended`, SRID, boundaries and the worldwide layer
