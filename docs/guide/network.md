# Outbound connections

> For: people who run kazamap, people who decide what a firewall or proxy allows, and people who run kazamap on a closed network.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/network.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> The list comes from reading the code of webui, api, tile-server and render. The hosts that the SES, SSM and Firebase SDKs actually connect to are inferred from the SDK defaults, not confirmed by recording the traffic.
> **The steps for closed networks (§6) involve security decisions: have a person review them before production**

---

## 1. Introduction

kazamap sends no telemetry (no usage data). It connects outside only to show maps, and when an administrator or a user sets up or does something that uses an outside service.

With no settings at all, kazamap connects outside for these three things:

- **Basemaps**: the browser that opens a map fetches the tiles of the chosen basemap (§2.1)
- **Fetching public data**: when a user chooses public data to import, api fetches it from the publisher (§3.1)
- **Importing from a URL**: api and the browser fetch from the URL the user enters (§3.2)

Everything else connects only when you set it up.

## 2. From the browser

### 2.1 Basemaps

The browser fetches only the tiles, style and glyphs (the shapes of the text) of the basemap in use.

| Basemap | Hosts | Shipped in |
|---|---|---|
| OpenFreeMap (Positron, Liberty, Bright, Dark, Fiord) | `tiles.openfreemap.org` | core |
| OpenStreetMap (light and dark) | `tile.openstreetmap.org` | core |
| Sentinel-2 cloudless | `tiles.maps.eox.at` | core |
| A region pack's basemaps | the hosts written in the pack (for example `basemap.nationalmap.gov` for USGS Topo in the us pack, `cyberjapandata.gsi.go.jp` for GSI in the jp pack) | region packs |

- Blank basemaps (made from the region masters, ready-made or built here) are served by kazamap, tiles and glyphs alike. They connect to nothing outside
- You can limit the basemaps in use under "Countries/regions and map" in System settings, or with `map.basemaps` in `app.yaml` ([Configuration reference](config-reference.md) §3)
- Basemaps that an administrator adds, and outside sources written in a style, are fetched from their own hosts

### 2.2 AI (personal keys)

Only when a user registers their own key and uses it in the in-app chat does the browser send directly to the AI provider.

| Provider | Host |
|---|---|
| Anthropic | `api.anthropic.com` |
| OpenAI | `api.openai.com` |
| Google Gemini | `generativelanguage.googleapis.com` |

`ai.user_key.access` decides who may use a personal key. With `none`, the key field does not appear and the browser sends nothing.

### 2.3 Preview of an import from a URL

When a user enters a URL, the browser first tries to read it directly (if it cannot, api fetches it).

### 2.4 Sign-in

- **OIDC**: the browser goes to the IdP's sign-in screen (the host of `issuer_url` in `auth.yaml`)
- **Firebase**: the browser connects to Firebase's sign-in screen and Google's authentication API
- **Password**: nothing outside

### 2.5 Connecting an AI client

When you connect an AI client (Claude and others) with OAuth, after you consent the browser goes to the client's return address (`claude.ai`, `chatgpt.com` and so on).

## 3. From api

### 3.1 Fetching public data

api fetches from the publisher when you choose public data to import, and when a scheduled import fetches it again. The same applies when you build the source data for the detailed zoom levels of a blank basemap, and what a region pack builds for the search box. Only hosts written in a region pack can be fetched (`https://` only).

| Region | Hosts |
|---|---|
| Global (core) | `naciscdn.org` (Natural Earth), `data.humdata.org`, `s3.us-east-1.amazonaws.com`, `github.com`, `media.githubusercontent.com` (geoBoundaries), `data.worldpop.org`, `minedbuildings.z5.web.core.windows.net`, `storage.googleapis.com` |

- A region pack adds the hosts written in it (for example `www2.census.gov` and `prd-tnm.s3.amazonaws.com` in the us pack). `plugin-api/check.ts <pack>` lists every host a pack fetches from. A pack can list its hosts in its own guide; the ones of the packs in this kazamap are listed here (nothing is listed when the build has none):

<!-- kazamap:pack-guides network -->

- For the public data you can import, see [Public data list](data.md)
- For data marked "download the file yourself", kazamap does not fetch anything (it only shows the link)
- A ready-made blank basemap is downloaded when you choose it in setup or System settings. The place is written in the region pack; for the official packs it is a release on GitHub, so allow `github.com` and the hosts GitHub redirects the files to (`release-assets.githubusercontent.com`, `objects.githubusercontent.com`)
- The region masters (states, counties and so on) are in the packs. They are not fetched
- To stop this, set `import.scenario_fetch: false`

### 3.2 Importing from a URL

api fetches from the URL a user enters (a file, a public Google Sheet, CKAN, ArcGIS, WFS, OGC API Features). Scheduled imports fetch again on every run.

- Internal addresses (private, loopback, link-local) are checked after the DNS lookup and are not fetched. The same goes for redirect targets
- You can limit the hosts with `import.url.allow_hosts` and `import.url.deny_hosts`. To stop this, set `import.url.enabled: false`

### 3.3 AI (organization key)

Only when `ai.provider` is set does api send to the AI provider with the organization's key (relaying the in-app chat, AI assist in import, and English translation of table and column names).

| Provider | Host |
|---|---|
| `anthropic` | `api.anthropic.com` |
| `openai` | `api.openai.com` |
| `gemini` | `generativelanguage.googleapis.com` |
| `ollama` | the host of `ai.base_url` (default `localhost:11434`) |

If you set `ai.base_url`, api sends to that host. "Check the connection" in the "AI" section of System settings only reads the model list (it sends once only when you press "Send once").

### 3.4 Mail and notifications

| What is sent | Host | Setting |
|---|---|---|
| Mail (SMTP) | `mail.host` | `mail` |
| Mail (Amazon SES) | the SES API (in the region of `mail.region`) | `mail` |
| Slack (Incoming Webhook) | the URL you write | `notify.webhooks` |
| Slack (Bot) | `slack.com` | `notify.webhooks` |
| webhook (JSON) | the URL you write | `notify.webhooks` |

Mail is used for notifications, invitations and password resets. If none of these are set, nothing is sent.

### 3.5 Error reports

Nothing is sent by default (`error_report.send: off`). api sends a report only when an administrator chooses "Users can send" and the person who hit the error checks the content and presses "Send to developers".

- The default destination is `report.kazamap.com`. You can change it to your own receiver with `error_report.endpoint`
- The content is encrypted with a public key before it is sent

### 3.6 Sign-in

- **OIDC**: api reads the configuration (discovery) and keys (JWKS) from the host of `issuer_url`, and receives tokens
- **Firebase**: api reads `www.googleapis.com` (the keys for ID tokens) and `identitytoolkit.googleapis.com` (when the password was changed)

### 3.7 Information about an AI client

Only when an AI client connects and identifies itself with a URL does api read that URL (when the consent screen is opened). Internal addresses are not fetched.

### 3.8 Database and Redis

If you connect to an existing database or Redis-compatible server, kazamap connects to that host (`db.yaml`, `redis.yaml`).

## 4. From tile-server and render

| Destination | When | Setting |
|---|---|---|
| Amazon S3 | when you choose an S3 destination for pre-generating tiles or exporting PMTiles | `destinations.yaml` |
| AWS Systems Manager (Parameter Store) | when `servers.yaml` is kept in Parameter Store | environment variable `TILE_SERVER_SERVERS_SSM` |
| The hosts of glyphs and sprites written in a style | when building map image tiles (what is fetched is kept for 7 days) | environment variables `RENDER_URL`, `RENDER_ASSET_ORIGINS` |
| Outside sources written in a style | when building map image tiles (from render) | the map's style |

S3 credentials are found the standard AWS way (task roles and so on).

## 5. What kazamap does not connect to

- **Telemetry and analytics**: none
- **Checking for new versions**: none. Check for new versions on [GitHub Releases](https://github.com/kazamap-hq/kazamap/releases)
- **Address search**: the search box looks things up inside kazamap and the database. Addresses are not sent outside
- **Fonts and components of the screens**: they are in the kazamap image. Nothing is loaded from a CDN
- **DuckDB extensions**: they are in the image. Nothing is fetched at run time

## 6. Running on a closed network

Where there is no internet access (for example a government network closed to the internet), do the following.

1. Write this in `app.yaml`

   ```yaml
   import:
     scenario_fetch: false   # do not fetch public data (import by handing over files)
     url:
       enabled: false        # do not import from URLs
   ```

2. For basemaps, use a blank basemap served by kazamap, or tiles kept inside your network (PMTiles and so on). Remove the outside basemaps with `map.basemaps`. For a blank basemap, download the two files of a ready-made one on another machine and add them with "Add from files" under "Countries/regions and map" in System settings. You can also build one from boundary files downloaded the same way, with "Build from boundary files" ([System settings](system-settings.md) §8.2)
3. Point AI, mail, notifications and error reports at servers inside your network, or leave them unset
4. For sign-in, use passwords or an IdP inside your network (OIDC)

Public data can be imported by handing over files downloaded from the publisher. What a region pack builds for the search box can also be built from files ([Searching for a place on the map](map-search.md) §4).

## 7. Only when building

When you build the kazamap images yourself, the build connects to the following. A running kazamap does not.

- Container images and packages (Docker Hub, npm, crates.io, the Debian repositories)
- Fonts (the releases of `github.com/openmaptiles/fonts` and `github.com/kazamap-hq/kazamap-fonts`)
- DuckDB extensions (`extensions.duckdb.org`)
- MapLibre Native (the releases of `github.com/maplibre/maplibre-native`) and Rust (`sh.rustup.rs`)
