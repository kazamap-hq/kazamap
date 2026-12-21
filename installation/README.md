# Installing kazamap

> For: the person who builds and starts kazamap on their own server or PC (Linux server, Mac, Windows, or a cloud VM).
> This is the core (English) version. The Japanese translation is in the ja_jp pack (`plugins/all_jp/ja_jp/installation/README.md`).
> This page only covers getting to the build. The facts about each service live in [`stack/README.md`](../stack/README.md); this page links there instead of repeating them.

## What you need

- Docker with **Compose v2.24 or later** (`docker compose version`). The generated `docker-compose.override.yml` uses `!reset`, which needs v2.24
- Git
- Memory: the raster tile worker (`render`) uses about 300–700 MB per thread. You can leave it out (below)

## Steps

1. **Get the code**

   ```bash
   git clone https://github.com/kazamap-hq/kazamap.git
   cd kazamap/stack
   ```

2. **Language and region packs (optional)**: kazamap itself is global and in English, and runs without any pack. For a country or region (its public data, basemaps and coordinate systems) or a language of the screens (Japanese, for example), clone its pack into `plugins/` — the table, the clone command and the `.env` lines are in [Language and region packs](../stack/README.md#language-and-region-packs). Packs are built into the images; `KAZAMAP_PLUGINS` chooses them (`none` = the core only).

3. **Compose your setup**: open [`customize/quick-compose.html`](customize/quick-compose.html) in a browser (it works from `file://`; the same page is on the website at `/start/compose/`). Pick the options, and it writes the `.env` and `docker-compose.override.yml` to put in `stack/`, plus the steps for your environment. Nothing you type leaves the page. See [`customize/README.md`](customize/README.md) for what it can't do for you (e.g. living with the development override).

4. **Check and start**

   ```bash
   docker compose config -q      # the files are readable
   docker compose up -d --build
   ```

5. **Finish in the browser**: open `http://<host>:<WEBUI_PORT>` (default 8080) and complete the setup screen. The database and Redis connections, sign-in, strict mode and encryption of configuration secrets are chosen there, not in `.env`.

## More details (in `stack/README.md`)

- [Language and region packs](../stack/README.md#language-and-region-packs): which packs there are, how to clone them, `.env`
- [Launch scenarios](../stack/README.md#launch-scenarios): standard (bundled DB), development (hot reload), BYO DB
- [Leaving out the raster tile worker (`render`)](../stack/README.md#leaving-out-the-raster-tile-worker-render)
- [The bundled PostGIS image (`db`)](../stack/README.md#the-bundled-postgis-image-db)
- Volumes and **where to back up the key volumes** (`key_store`, `tile_key_store`): under "1. Standard" in [Launch scenarios](../stack/README.md#launch-scenarios)
- [Access URLs and ports](../stack/README.md#access-urls)

## Guides

- [Installing into an existing PostgreSQL (RDS, etc.)](../docs/guide/existing-db.md)
- [The address of the kazamap screen (public URL)](../docs/guide/public-url.md)
- [Putting a WAF in front of kazamap](../docs/guide/front-waf.md)
- [Private layer tiles in strict mode (signing keys and CDN)](../docs/guide/private-tiles.md)
