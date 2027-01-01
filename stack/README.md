# kazamap local stack

> This is the core (English) version. The Japanese translation is in the ja_jp pack (`plugins/all_jp/ja_jp/stack/README.md`).

## Premise: bundled DB recommended (BYO DB is optional)

`docker compose up` alone starts everything, including the bundled PostGIS (the `db` service).
Connection settings for the DB, Redis, authentication and so on are not passed by env. After starting, open the setup
wizard in the browser and decide them there (nothing to enter for the bundled setup).
When the wizard finishes, api also calls tile-server's `POST /setup`, so tile-server is initialized at the same time.

```bash
docker compose up --build
# → open http://localhost:8080 and finish the wizard
```

No `.env` is needed. To change ports or other options, copy `.env.example` to `.env` and edit it.
The key between api and tile-server (`TILE_SERVER_API_KEY`) is created on the first start, in the `tile_api_key` volume; a value in `.env` always wins over it.

The entry point (steps up to the build) is [`installation/README.md`](../installation/README.md). To choose ports, BYO, whether to run render and the tuning options and get a `.env` and `docker-compose.override.yml`, use the compose page [`installation/customize/quick-compose.html`](../installation/customize/quick-compose.html) (the same page is on the website at `/start/compose/`).

---

## Language and region packs

kazamap itself is **global and in English**: the screens, the guides and the global public data (Natural Earth, geoBoundaries, WorldPop and so on) work with no pack at all. A **pack** adds a country or region (its public data, basemaps, region master, geocoder), a language (the translation of the screens and guides, value readings, encodings) or coordinate systems (SRIDs). A **bundle** groups the packs of one country or region.

Packs live in their own repositories. Clone them into `plugins/` at the root of this repository (the folder name must be the bundle's id); the build puts them into the images.

| Country or region | Bundle (folder) | Packs inside | Repository |
|---|---|---|---|
| Japan (Japanese screens and guides) | `plugins/all_jp` | region `jp`, language `ja_jp`, coordinate systems `jp_crs` | [kazamap-hq/kazamap-plugin-jp](https://github.com/kazamap-hq/kazamap-plugin-jp) |
| United States | `plugins/us_all` | region `us`, language `en_us`, coordinate systems `us_crs` | [kazamap-hq/kazamap-plugin-us](https://github.com/kazamap-hq/kazamap-plugin-us) |

The packs inside a bundle are git submodules, so clone with `--recurse-submodules`. For example, for Japan:

```bash
cd kazamap
git clone --recurse-submodules https://github.com/kazamap-hq/kazamap-plugin-jp plugins/all_jp
```

If the packs' folders are empty (cloned without `--recurse-submodules`), run `git submodule update --init` in the bundle's folder. To update a bundle later, run `git pull --recurse-submodules` there and build again.

Then, in `stack/.env`:

```bash
# Which packs go into the build: empty = every pack in plugins/, none = no packs (the core only), or ids separated by commas
KAZAMAP_PLUGINS=all_jp
# The country or region setup chooses first (empty = guessed from the browser's language). Setup writes the choice to app.yaml (regions)
KAZAMAP_DEFAULT_REGIONS=jp
```

and build again (`docker compose up -d --build`). The screen language follows each person's choice and the browser; the language packs in the build are the choices.

- In import, the value readings, encodings and coordinate systems of a bundle's language and coordinate system packs are offered only while its region is chosen in setup (`regions` in `app.yaml`). With Japan and the United States both built in and only the United States chosen, Shift_JIS and the Japanese coordinate systems are not offered
- A pack without the official signature is loaded only when you name it in `KAZAMAP_PLUGINS_UNSIGNED`
- To build the core only even with packs in `plugins/`, set `KAZAMAP_PLUGINS=none`
- Writing your own pack: [`docs/plugins/README.md`](../docs/plugins/README.md) and [`plugin-api/README.md`](../plugin-api/README.md)

---

## Launch scenarios

### 1. Standard (bundled DB, recommended)

```bash
docker compose up --build
```

Services started: **api / webui / db (bundled PostGIS) / redis-app / tile / redis-tile / render**

- tile-server is pulled in with `include:` from [../tile-server/docker-compose.yaml](../tile-server/docker-compose.yaml).
- The api and tile-server images bundle `kazamap-shared` (`../shared`), so
  **the repository root is the build context** (see `api/Dockerfile` / `tile-server/Dockerfile`;
  the ignore file is `.dockerignore` at the root).
- Named volumes that persist:

  | volume | Contents |
  |---|---|
  | `config_store` | api configuration (db/redis/app/auth.yaml in `/var/lib/kazamap`) |
  | `tile_config_store` | tile-server configuration (db/redis.yaml in `/var/lib/kazamap-tile`) |
  | `key_store` | Key that encrypts api's configuration secrets (`/var/lib/kazamap-keys/config.key`; created only when encrypting) |
  | `tile_key_store` | Key that encrypts tile-server's configuration secrets (separate from api's key) |
  | `tile_pmtiles_store` | PMTiles made by tile-server (`/app/pmtiles`: generated basemaps and automatic layer exports) |
  | `db_store` | Data of the bundled PostGIS |
  | `raster_store` | Imported rasters as COG files (`/var/lib/kazamap-raster`; api writes them, tile-server serves them) |
  | `import_reports` | Import reports (`/var/lib/kazamap-import-reports`: addresses that could not be geocoded, and so on; can include users' addresses) |
  | `font_store` | Fonts added at run time under "Fonts" in System settings (api writes them, webui serves them; if lost, add them again) |
  | `ingest_temp` | Temporary files of imports (deleted when done; no backup needed) |

  **Back up the key volumes (`key_store`, `tile_key_store`) somewhere other than the configuration volumes.**
  When configuration secrets are encrypted (strict mode, or encryption turned on in setup or System settings),
  losing the key means re-entering every secret entered in the screens (DB and Redis passwords, OIDC, mail, AI keys, etc.).
  If they are kept together, a leaked configuration backup leaks the key with it.
  `docker compose down -v` deletes the key volumes too.
  Steps to back up and restore every volume: [Backup and restore](../docs/guide/backup.md).

  **Rotating the keys**:
  - api: "Rotate the key" under "Config secrets" in System settings. It rewrites the configuration files and `.bak` with the new key and deletes old key files that are no longer used (`config.key.<key id>`).
    If some files could not be written and an old key remains, fix them and press "Encrypt" to continue
  - tile-server: `docker compose exec tile kazamap-tile config rekey` (if it stops halfway, `kazamap-tile config rekey --resume`). The running tile-server does not need a restart
  - Configuration backups taken before rotating can only be read with the old key. Save the key volumes before pressing it, and back up again after rotating

---

### 2. Development (hot reload)

```bash
cp docker-compose.override.yml.example docker-compose.override.yml
docker compose up --build
```

With `docker-compose.override.yml` in place, `docker compose up` reads it automatically (no `-f` needed).

- api / tile / webui start with the source bind-mounted and in watch mode (edits apply immediately).
  api / tile also mount `../shared`, run `npm ci` at startup and re-link `kazamap-shared`.
- The DB is the bundled `db` as in the standard setup. redis-app / redis-tile are also local containers (ports published to the host).
- webui runs the vite dev server (HMR) instead of nginx: http://localhost:5174
- To wipe the configuration and the DB and start over from the wizard: `./clear_start.sh`

> **Compose v2.24+ required** (for the `!reset null` syntax).

---

### 3. BYO DB (connect to your own DB)

To point at an external endpoint (RDS etc.) instead of the bundled DB, choose "Use my existing PostgreSQL / PostGIS" in the setup
wizard and enter the connection there ([Installing into an existing PostgreSQL](../docs/guide/existing-db.md)). If you don't need the bundled `db` service, leave it out in the override (the compose page writes `profiles` for it).

Only tile-server can bootstrap itself from env: pass `DATABASE_URL` and it generates db.yaml at startup and initializes itself
(api's `POST /setup` then gets 409, which is treated as success).

---

## Access URLs

| Service | URL | Notes |
|---|---|---|
| webui (standard) | http://localhost:8080 | nginx. Proxies `/api/` and `/tiles/` |
| webui (development) | http://localhost:5174 | vite dev server (HMR) |
| api | http://localhost:3000 | |
| tile-server | http://localhost:3030 | Admin endpoints use Bearer auth with `TILE_SERVER_API_KEY`, or with the created key when it is empty (`docker compose exec tile cat /var/lib/kazamap-tile-api-key/api.key`) |
| db (bundled PostGIS) | localhost:5433 | Change with `BUILTIN_DB_PORT`. By default only on the host's 127.0.0.1 (`BUILTIN_DB_BIND_ADDRESS`) |
| redis-app | development only, localhost:6380 | For api (the image is Valkey) |
| redis-tile | development only, localhost:6381 | For tile-server only (the image is Valkey) |

---

## The bundled PostGIS image (`db`)

`imresamu/postgis:17-3.6-trixie` (Debian 13, PG 17, PostGIS 3.6, GEOS 3.13, PROJ 9.6). A layer's `simplify: "coverage"` (`ST_CoverageSimplify`) needs GEOS 3.12 or later. The official `postgis/postgis` and imresamu's bookworm images use Debian's packaged GEOS (3.9–3.11), so they don't work.

## Leaving out the raster tile worker (`render`)

By default, the worker `render` (`render/`; Ubuntu 24.04, MapLibre Native) that draws raster tiles (`.png`, `.webp`) also starts. The image is about 550 MB, and the first build downloads the MapLibre Native core (about 360 MB). While running, drawing heavy layers uses roughly 300–700 MB of memory per thread.

If you don't need raster tiles or want the space back, you can leave it out (MVT tiles still work; raster URLs return 501):

1. Write `RENDER_URL=` (empty) in `.env` (tile-server stops calling the worker)
2. Don't start the worker: `docker compose up -d --scale render=0` (adding `profiles: ["raster"]` to `render` in the compose override does the same; then it runs only when started with `--profile raster`)
3. Delete the built image: `docker image rm kazamap-dev-render` (find the name with `docker images | grep render`)

The number of tiles drawn at once is `RENDER_THREADS` (default: the CPU count, max 4); the memory ceiling is `RENDER_MAX_RSS_MB` (recreate the renderer when exceeded; default 0 = don't watch).

---

## Running tile-server on its own

tile-server has its own compose file and can start without the kazamap stack
(the build context is the repository root, so run it inside this repository).

```bash
cd ../tile-server
cp .env.example .env   # set DATABASE_URL
docker compose up --build
```

To pass `DATABASE_URL` at startup, uncomment the `DATABASE_URL:` line in `docker-compose.yaml`
(it is commented out by default so that, when included from stack, it doesn't pick up the value in stack's `.env`).
Without it, initialize by sending the connection details to `POST /setup`.
