# Customizing the setup (quick-compose)

> For: the person who changes ports, leaves out services, or tunes kazamap before starting it. Start from [`../README.md`](../README.md).
> This is the core (English) version. The Japanese translation is in the ja_jp pack (`plugins/all_jp/ja_jp/installation/customize/README.md`).

[`quick-compose.html`](quick-compose.html) is a single page that works from `file://` (the website has the same page at `/start/compose/`). Pick the options and it writes two files for `stack/`:

- **`.env`**: only the options you changed are written as values. Options left at their defaults appear as comments (`# WEBUI_PORT=8080`), so when an upgrade changes a default, the new default applies
- **`docker-compose.override.yml`**: only what differs from `stack/docker-compose.yaml`: `profiles` to leave out services, `depends_on: !reset []` for `tile` when it uses an external Redis, and `environment` entries for variables the main compose does not pass (tuning options, `KZ_ENV_*`, `KZ_CONFIG_KEY`)

Secrets (`TILE_SERVER_API_KEY` etc.) are generated in your browser with `crypto.getRandomValues`. The page sends nothing anywhere. Risky choices (binding to `0.0.0.0`, `WEBUI_CSP_MODE=off`, a short API key) are marked with a warning, but the page does not stop you.

The database and Redis connections, sign-in (except the Firebase build settings), strict mode, a WAF in front and encryption of configuration secrets are **not** in these files. You choose them in the setup screen after starting.

## What the page can't do for you

### Living with the development override

Compose reads only one `docker-compose.override.yml` automatically. If you already use the development one (`docker-compose.override.yml.example`), don't overwrite it. Either:

- merge the `services:` of both by hand into one `docker-compose.override.yml`, or
- save the generated one under another name and list every file (with `-f`, the automatic override is no longer read):

  ```bash
  docker compose -f docker-compose.yaml -f docker-compose.override.yml -f quick-compose.override.yml up -d --build
  ```

### Bringing a left-out service back

The override leaves services out with `profiles`, so they start only when you name the profile.

| Left out | Start it once | Bring it back for good |
|---|---|---|
| Bundled DB (`db`, when you chose BYO) | `docker compose --profile builtin-db up -d` | Remove the `profiles` line under `db` |
| Raster tile worker (`render`) | `docker compose --profile raster up -d` | Remove the `profiles` line under `render` **and** `RENDER_URL=` from `.env` (an empty `RENDER_URL` makes tile-server answer 501 for raster tiles) |
| Bundled Valkey (`redis-tile`, when you chose an external Redis) | `docker compose --profile bundled-redis up -d` | Remove the `profiles` line under `redis-tile`, the `depends_on: !reset []` under `tile`, and `REDIS_URL` from `.env` |

Then run `docker compose up -d` again. For `render`, see also [Leaving out the raster tile worker](../../stack/README.md#leaving-out-the-raster-tile-worker-render) (removing the image).

### Changing packs later

Packs are built into the images. After changing `KAZAMAP_PLUGINS` or `KAZAMAP_PLUGINS_DIR`, run `docker compose up -d --build`. `KAZAMAP_DEFAULT_REGIONS` is only the initial value; after setup, the active regions are in `app.yaml` (`regions`).

### Using an existing database

Choosing "Existing DB (BYO)" only leaves out the bundled DB. Connect it in the setup screen; see [Installing into an existing PostgreSQL](../../docs/guide/existing-db.md).

## For developers

### Adding or changing an option

All options live in one JSON block in the page (`<script type="application/json" id="qc-items">`). The form, `.env`, the override, the warnings and the checks are all built from it. The comment just above the block explains the fields (`to`, `when`, `detail`, `emptyIsValue`, `genOnLoad`, `initByLang`).

- `to: "env"`: the main compose already receives it as `${NAME}`; it goes only into `.env`
- `to: "tile" | "render" | "api"`: the main compose doesn't pass it; the value goes into `.env` and the override adds `NAME: ${NAME}` to that service's `environment`

### Copying the page to the website (for AI agents)

`quick-compose.html` here is the source of truth. When you change it, copy it to the website (the repository kazamap-hq/site) at the same time. An AI agent (Claude Code etc.) does the copying; a person only reviews the diff.

1. Replace everything from `<!-- quick-compose:begin -->` to `<!-- quick-compose:end -->` (including the marker lines) in `site/ja/start/compose/index.html` and `site/en/start/compose/index.html` with the same range from the source. Don't touch anything outside the markers (the site header and footer, `site.css`, `<title>`, `hreflang`)
2. The block carries both Japanese and English, so both pages get the same content. On the website the page language comes from `<html lang>` (the source uses the browser language)
3. Don't copy the CSS outside the markers in the source (colour variables, body font): it's only there for `file://`. The website uses the variables in `site.css`. Inside the markers, colours are written only as `var(--…)`, with the same names on both sides
4. Run the check below
5. If the website's install page (`site/{ja,en}/start/index.html`: requirements, steps) now disagrees with the page, fix it at the same time

### Checking for drift

```bash
node installation/customize/check.mjs              # needs node and docker
node installation/customize/check.mjs --no-docker  # skip docker compose config
node installation/customize/check.mjs --site=../site  # also check the website copies (a clone of kazamap-hq/site)
```

It checks that:

1. every variable in the JSON is received by the compose files (`to: "env"`) or read by that service's code (`to: "tile" | "render" | "api"`)
2. the output for each combination (bundled DB / BYO × render on / off × bundled Valkey / external Redis, plus all tuning options and `KZ_ENV_*`) passes `docker compose config` against a copy of the compose files, and the added variables reach their service with their values
3. with `--site`, the two website pages match the source between the markers

On GitHub it runs only by hand (`.github/workflows/quick-compose.yml`, `workflow_dispatch`) until the public release.
