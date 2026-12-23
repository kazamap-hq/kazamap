<p align="center">
  <img src="assets/logo/kazamap-logo.svg" alt="kazamap" width="280">
</p>

<p align="center">
  An open source WebGIS on PostgreSQL / PostGIS that you run on your own server.<br>
  Fast start. Quick import. Open maps.
</p>

<p align="center">
  <a href="https://kazamap.com">Website</a> ·
  <a href="https://docs.kazamap.com">Docs</a> ·
  <a href="LICENSE">Apache License 2.0</a>
</p>

---

Your data stays in PostgreSQL. kazamap adds the screens, the tile server and the import pipeline around it: pick a
public dataset or drop a file, and it becomes a table you can see on a map, edit, style and share, all in the browser.

**Already using QGIS? Keep it.** Both work on the same PostGIS tables. Do the analysis and heavy editing in QGIS, and
give everyone else a browser link to view and fix the data, with nothing to install.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/guide/shots/dark/map-steps.webp">
  <img src="docs/guide/shots/light/map-steps.webp" alt="A world map of countries coloured in steps by population, with the style panel open">
</picture>

## What you can do

- **Import** public data by name (Natural Earth, geoBoundaries, HDX COD-AB, WorldPop, building footprints, ... and a
  country's own data through its pack) or your own files: Shapefile, GeoPackage, GeoJSON, KML/KMZ, GPX, FlatGeobuf,
  FileGDB, CSV/TSV, Excel, Parquet/GeoParquet, GeoTIFF/COG, ArcGIS FeatureServer, WFS and OGC API Features
- **Browse and edit** tables in a grid next to the map, shapes included, with the history of every row
- **Style and combine** layers into maps, print them or export the data, and share maps and layers by link
- **Query** with SQL and save the result as a layer
- **Serve tiles** (vector and raster) from the built-in tile server, with a per-layer cache that you control
- **Work with AI assistants** through an MCP endpoint that reads tables and drafts imports and SQL, within the
  permissions of an API key

## How it works

- **PostGIS included, or bring your own.** `docker compose up` starts everything, PostGIS included. You can also
  connect an existing PostgreSQL or Amazon RDS: plain SQL and PL/pgSQL, no custom extensions
- **No triggers on your tables.** kazamap does not add triggers or change your tables. Its own records live in a
  schema of its own
- **Permissions are PostgreSQL roles.** Access follows the database roles you already manage. Sign in with a password,
  an OIDC provider (Entra ID, Keycloak, Cognito, ...) or Firebase
- **A tile cache you control.** Per layer: query directly, serve from cache, or let kazamap decide. Rebuilt caches are
  swapped in atomically, and tiles export to PMTiles
- **No telemetry, no sign-up.** kazamap contacts outside services only for what you choose, such as basemaps, public
  datasets and AI

## Quick start

Any machine with Docker (Docker Compose v2.24 or later) will do, including a laptop.

```bash
git clone https://github.com/kazamap-hq/kazamap.git
cd kazamap/stack
cp .env.example .env   # set TILE_SERVER_API_KEY to a long random string
docker compose up --build
```

Open <http://localhost:8080> and finish the setup in the browser. With the bundled PostGIS there is almost nothing to
fill in. The first build takes a while.

Next: [installation/README.md](installation/README.md) (ports, an existing database, upgrades, backups) and the
[compose builder](installation/customize/quick-compose.html), which writes a `.env` and an override for your setup.

## Country and language packs

kazamap is global and in English out of the box. A pack adds a country or region (its public data, basemaps,
coordinate systems, address search) or a language (the screens and guides). Clone a bundle into `plugins/` and build
again:

| Country or region | Bundle | Repository |
|---|---|---|
| Japan (with Japanese screens and guides) | `plugins/all_jp` | [kazamap-hq/kazamap-plugin-jp](https://github.com/kazamap-hq/kazamap-plugin-jp) |
| United States | `plugins/us_all` | [kazamap-hq/kazamap-plugin-us](https://github.com/kazamap-hq/kazamap-plugin-us) |

```bash
git clone --recurse-submodules https://github.com/kazamap-hq/kazamap-plugin-us plugins/us_all
```

See [stack/README.md](stack/README.md#language-and-region-packs) for the settings. To write a pack for another country,
start from [docs/plugins/README.md](docs/plugins/README.md).

## Documentation

- [docs.kazamap.com](https://docs.kazamap.com): the user guide (the source is [docs/guide/](docs/guide/))
- [installation/](installation/README.md) and [stack/](stack/README.md): running and configuring kazamap
- [docs/plugins/](docs/plugins/README.md): writing country, language and import packs

## Repository layout

| Folder | What it is |
|---|---|
| `api/` | The API server (Node, TypeScript), including the import pipeline and migrations |
| `tile-server/` | The tile server (vector tiles and raster COGs) |
| `render/` | The raster renderer (Rust) |
| `webui/` | The web UI (React) |
| `shared/` | Code shared by the api, the tile server and the web UI |
| `plugin-api/` | The pack contract, its checks and the pack templates |
| `mcp/` | The MCP bridge for AI assistants |
| `stack/`, `installation/` | Docker Compose and the installation guide |
| `docs-site/`, `docs/` | The docs site and the guides |

## Contributing

kazamap is open source, not open contribution: pull requests from outside are closed, but issues (bugs, requests,
opinions on the design) are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), [GOVERNANCE.md](GOVERNANCE.md) and
[the design on one page](docs/design-overview.md).
Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
If you use kazamap, you are welcome to be listed in [ADOPTERS.md](ADOPTERS.md).

## License

[Apache License 2.0](LICENSE). Free for commercial use. The kazamap name and logo are covered by
[TRADEMARKS.md](TRADEMARKS.md).

© 2026 Tasuku Kazama ([@tasukaz](https://github.com/tasukaz))
