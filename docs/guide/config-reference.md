# Configuration reference (administrators only)

> For: kazamap administrators (admin) and people who edit the config files directly.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/config-reference.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `shared/types/setup.ts` (`AppConfig`), `shared/types/error_report.ts` (`ErrorReportConfig`); the defaults are in each manager.
> The "Key" tables are checked against the types by the golden test `api/test/golden/config_reference.ts` (every key written here exists in the types, and no key in the types is missing). When you add a key to the types, write it here too.

---

## 1. Config files

kazamap's settings are in YAML files in the config folder (`CONFIG_DIR`).

| File | Contents | How to change it |
|---|---|---|
| `app.yaml` | Settings for the whole app (this page) | Each section of System settings, or its YAML tab |
| `auth.yaml` | How people sign in | "Authentication" in System settings |
| `db.yaml` | The database connection | "Database" in System settings |
| `redis.yaml` | The Redis-compatible connection | "Redis-compatible" in System settings |

This page covers every key in `app.yaml`. Change `auth.yaml`, `db.yaml` and `redis.yaml` with the forms in [System settings](system-settings.md). For tile-server's `servers.yaml`, see [Running tile-server for several databases](tile-server-multi-db.md).

### 1.1 How to write it

- Keys you don't write use their defaults. The "Default" column in the tables below is the value used when a key is not written
- Passwords and keys written as `${KZ_ENV_…}` are read from the api's environment variables (e.g. `api_key: ${KZ_ENV_ANTHROPIC_API_KEY}`). You can use this form for `ai.api_key`, `ai.base_url`, each key under `mail`, `notify.email.to`, `url`, `token` and `headers` in `notify.webhooks`, `status.token`, and `public_url` (only `${KZ_ENV_PUBLIC_URL}`). Names that don't start with `KZ_ENV_` become empty
- What you save takes effect at once. Files edited by hand are reloaded in about 2 seconds. Keys marked "takes effect on restart" don't take effect until the api is restarted
- Saving from System settings removes comments you wrote by hand. The content before saving is kept in `app.yaml.bak`

### 1.2 Role values

Keys that decide who can use something take these values.

| Value | Who can use it |
|---|---|
| `none` | Nobody (the feature is hidden) |
| `admin` | Administrators only |
| `user` | Everyone who is signed in (administrators included) |
| `granted` | Administrators, and users an administrator has given the permission (only `export.access` and `data_export.access`) |

## 2. App URL and connections

| Key | Default | What it does |
|---|---|---|
| `public_url` | The `API_BASE_URL` environment variable | The URL of the screen (origin only, like `https://map.example.com`). It is the base for sign-in redirects, links in emails and public links. For details, see [the public URL](public-url.md) |
| `cors` | Not sent | CORS headers. `true` allows any origin. Written as an object, it is passed as options (`origin`, `credentials` and so on) to the [cors](https://github.com/expressjs/cors) package |
| `tile_server_endpoint` | `/tiles` | The URL the screen gets tiles from. Points to tile-server's `/tiles` |
| `cog_endpoint` | `/cogs` | The URL for imported images (COG). Points to tile-server's `/cogs` |
| `tile_server.allow_loose` | `false` | When the api is in strict mode and tile-server is not in strict mode, or accepts its admin endpoints without a key, kazamap stops saving new layers and similar actions. `true` takes on that risk and doesn't stop them (strict mode only) |
| `status.token` | Not set | The token for monitoring. With `Authorization: Bearer <token>`, `GET /api/healthz?detail=1` returns the detailed status (each service, the queues). 16 characters or more, or `${KZ_ENV_…}`. Without it, only administrators see the details (`GET /api/system/status`) |

## 3. Countries/regions and map

| Key | Default | What it does |
|---|---|---|
| `regions` | The `KAZAMAP_DEFAULT_REGIONS` environment variable | The countries and regions to use (a list of region pack ids, like `[us]`). Basemaps and fonts of regions left out are not shown |
| `default_locale` | The recommendation for the country chosen at setup | The screen's initial language and the language of emails (`en_US`, or a language of a language pack in the build such as `ja_JP`). A language the person chose on screen comes first |
| `map.basemaps` | All built-ins of the core and the enabled regions | The basemaps to use. List built-in ids or basemap definitions. An object with a built-in id overrides some fields of that built-in. Blank basemaps made from the masters are added at the end even if they are not listed here. To leave one out, write `{ id: …, hidden: true }` |
| `map.colors` | The core defaults | Accent colors per basemap kind (`light`, `dark`, `imagery`). Used when a basemap definition doesn't give colors |
| `map.default_basemap` | Same as `map.default_dark_basemap` | The default basemap for the light theme (id) |
| `map.default_dark_basemap` | The first one of kind `dark` (if none, the first in the list) | The default basemap for the dark theme (id) |
| `map.purpose_defaults` | The two above | Defaults per use (`view`: maps, `import`: imports, `edit`: shape editing). In the form `{ view: { light: …, dark: … } }` |
| `map.fonts` | All built-ins | Fonts for labels. List built-in ids or font definitions |
| `map.default_font` | The first font that fits the screen's language | The default font (id). A font that doesn't support the screen's language is not used even if written here (the first font that fits that language is used) |
| `map.glyphs` | `/fonts/{fontstack}/{range}.pbf` | The URL of the glyphs |
| `map.default_view` | The region's extent if there is one region; the whole world if there are several | The map's initial view. `{ center: [longitude, latitude], zoom: 5 }` or `{ bbox: [west, south, east, north] }` |
| `map.basemap_style_guest` | `true` | Whether to serve the blank basemaps' style to people who are not signed in. `false` only takes effect in strict mode |
| `map_raster_url` | `random` | The id in the URL of map image tiles. `random` (an id that can't be guessed) or `map_uid` (the map's uid). For details, see [System settings](system-settings.md) §8.4 |

## 4. Permissions and SQL

| Key | Default | What it does |
|---|---|---|
| `role_check_cache_sec` | `5` | Seconds before a user's roles are read again. A change in Manage users can take up to this many seconds to take effect. `0` reads them every time |
| `sql_access` | `user` | Who can use the query tab and query layers (§1.2). `none` hides the query tab |
| `sql_write_access` | `admin` | Who can run writes from the query tab (`none` or `admin`). `admin` means administrators, and users an administrator allowed to write in Manage users. Simple mode only (in strict mode the query tab is always read-only) |
| `api_key.access` | `user` | Who can use API keys (§1.2; checked against the key owner's role). People left out can't create keys, and their existing keys get 403 (the keys are kept and work again when you change it back). Separate from `ai.mcp_oauth.access` |
| `query.max_result_bytes` | `33554432` (32 MB) | The size limit of a query result (bytes). Rows beyond it are not returned, and the result is cut off there |

## 5. Imports

| Key | Default | What it does |
|---|---|---|
| `import.default_schema` | `public` | The default schema to import into |
| `import.max_upload_bytes` | 1 GB | The limit of a file sent in one go (bytes). The screen sends files the `import.upload` way below |
| `import.upload.max_bytes` | 20 GB | The limit of one file sent the resumable way (bytes) |
| `import.upload.ttl_hours` | `24` | How long files that were partly sent or not imported are kept (time since the last write) |
| `import.temp_ttl_hours` | `24` | How long before leftover temporary files are removed |
| `import.concurrency` | `1` | How many imports run at the same time (per api process). Takes effect on restart |
| `import.memory_limit` | `2GB` | The memory limit for reading one import (in DuckDB's format). Anything beyond it is written to temporary files |
| `import.read_timeout_sec` | `3600` | The time limit for reading one import (seconds) |
| `import.reference` | The scenarios' default names | The reference data tables used for matching addresses, joining by county code and so on. Write one per kind, like `us.county: { schema: public, table: us_counties }` |
| `import.report_ttl_days` | `30` | Days to keep import reports (such as the list of addresses that couldn't be located) |
| `import.scenario_fetch` | `true` | Whether kazamap fetches public data by itself. On a closed network, set `false` and hand it the files |
| `import.url.enabled` | `true` | Whether importing from a URL is allowed. `false` on a closed network |
| `import.url.access` | `user` | Who can import from a URL (§1.2) |
| `import.url.allow_hosts` | No limit | Hosts that may be fetched. `example.com` (that host only), `*.example.com` (hosts under it and example.com itself) |
| `import.url.deny_hosts` | None | Hosts that are never fetched (takes priority over `allow_hosts`) |
| `import.url.allow_private_cidrs` | None | Private addresses that may be fetched (`10.1.2.0/24` and so on). Write them only when fetching from servers on your own network. Link-local addresses (`169.254.0.0/16` and so on) stay closed even if written. An opened range is reachable on any port, so write only the hosts you need, as `/32`. Basemap styles on these addresses are read too, and their contents are in the `style.json` of public links ([Sharing](sharing.md) §5.3) |
| `import.url.allow_http` | `true` | Whether unencrypted `http://` is allowed |
| `import.url.max_bytes` | `import.max_upload_bytes` | The total limit fetched for one import (bytes) |
| `import.url.timeout_sec` | `1800` | The time limit for one fetch (seconds) |
| `import.url.preview_max_bytes` | 100 MB | The limit received for the preview (bytes) |
| `import.sync.enabled` | `true` | Whether scheduled imports can be used. With `false`, none can be registered and registered ones don't run. Switching back to `true` takes effect on restart |
| `import.sync.max_failures` | `3` | A schedule stops after failing this many times in a row. `0` never stops it |

## 6. AI

| Key | Default | What it does |
|---|---|---|
| `ai.provider` | None (not used) | Where the organization key is sent (`anthropic`, `openai`, `gemini`, `ollama`). `gemini` is only for conversations on screen, not for AI assist in imports |
| `ai.model` | `claude-opus-5-5` for `anthropic` | The model. Required for anything other than `anthropic` |
| `ai.api_key` | None | The organization key. Writing it as `${KZ_ENV_…}` is recommended (`ollama` doesn't need one) |
| `ai.base_url` | The provider's default | The API endpoint. For `openai` and `ollama`, up to `/v1` (the default for `ollama` is `http://localhost:11434/v1`). For `anthropic` and `gemini`, only when going through a proxy |
| `ai.access` | `user` | Who can use AI with the organization key (§1.2) |
| `ai.timeout_sec` | `120` | The time limit for one request (seconds) |
| `ai.effort` | `medium` | Anthropic's effort (`low`, `medium`, `high`, `xhigh`, `max`) |
| `ai.user_key.access` | `user` | Who can use their own key (§1.2). `none` hides the key field in My page |
| `ai.auto_translate.table_names` | `true` | Whether imports translate table names that are not in English into English with AI and use them as the new table's name |
| `ai.auto_translate.column_names` | `true` | Likewise, whether column names are translated into English |
| `ai.draft.ttl_days` | `7` | Days to keep drafts made by AI |
| `ai.draft.max_body_bytes` | 1 MB | The size limit of one draft (bytes) |
| `ai.mcp_oauth.access` | `user` | Who can connect from AI clients with OAuth (§1.2). `none` blocks connecting (this can be turned off separately from API keys) |
| `ai.mcp_oauth.access_token_ttl_sec` | `3600` | The lifetime of access tokens (seconds) |
| `ai.mcp_oauth.refresh_token_ttl_days` | `30` | The lifetime of refresh tokens (days). Extended every time one is used |
| `ai.mcp_oauth.redirect_uris` | The redirect URLs of Claude, ChatGPT, VS Code and Cursor (below) | Redirect URLs allowed in strict mode (exact URL match). Not checked in simple mode (https and local addresses are allowed) |
| `ai.mcp_oauth.allow_loopback` | `true` | Whether strict mode allows redirect URLs to local addresses (`localhost`, `127.0.0.1`, `[::1]`). Used by local clients such as Claude Code |

The default of `ai.mcp_oauth.redirect_uris`:

```yaml
- https://claude.ai/api/mcp/auth_callback
- https://chatgpt.com/connector_platform_oauth_redirect
- https://vscode.dev/redirect
- https://www.cursor.com/agents/mcp/oauth/callback
```

## 7. Notifications and mail

How to send mail is written in one place, `mail`. Notification, password reset and invitation emails are all sent with it.

| Key | Default | What it does |
|---|---|---|
| `mail.transport` | `smtp` | How to send (`smtp`, `ses`) |
| `mail.from` | None | The sender (`kazamap <noreply@example.com>` or an address) |
| `mail.host` | None | The SMTP server |
| `mail.port` | 465 if `secure`, otherwise 587 | The SMTP port |
| `mail.secure` | `false` | `true` uses TLS from the start. `false` uses STARTTLS (if the server supports it) |
| `mail.user` | None | The SMTP user |
| `mail.pass` | None | The SMTP password. Write it as `${KZ_ENV_SMTP_PASSWORD}` |
| `mail.region` | AWS's standard lookup | The region for `ses`. Don't write credentials; leave them to the task role or similar |
| `mail.default_locale` | `default_locale` | The language of emails when the person's language is unknown |
| `notify.email.to` | None | Addresses that always get notification emails |
| `notify.email.notify_owner` | `true` | Whether the person who registered a schedule gets them too |
| `notify.webhooks` | None | A list of webhook destinations (the 3 forms below) |
| `notify.events` | All | Events to send. `import_schedule_failed`: failed; `import_schedule_disabled`: stopped; `import_schedule_recovered`: recovered; `import_schedule_changed`: a whole scheduled run created a new table, or there were files not imported because the read settings didn't fit |
| `notify.locale` | `default_locale` | Language of the notification text (`ja_JP`, `en_US`, ...; the translations come from language packs). Notifications go to shared destinations, not to one person, so this decides the language. Without `default_locale` either, English |

The forms of `notify.webhooks`:

```yaml
notify:
  webhooks:
    - type: slack           # Slack Incoming Webhook
      url: ${KZ_ENV_SLACK_WEBHOOK_URL}
    - type: slack_bot       # Slack Bot (chat.postMessage)
      token: ${KZ_ENV_SLACK_BOT_TOKEN}
      channel: "#gis"
    - type: json            # POST { event, title, text, data } to any URL
      url: https://hooks.example.com/kazamap
      headers:
        Authorization: Bearer ${KZ_ENV_HOOK_TOKEN}
```

## 8. Exports and public links

| Key | Default | What it does |
|---|---|---|
| `export.access` | `admin` | Who can pre-generate tiles (seed) and export PMTiles (§1.2) |
| `data_export.access` | `user` | Who can export data (CSV, Excel, GeoJSON and so on) (§1.2) |
| `data_export.ttl_hours` | `24` | How long exported files are kept |
| `data_export.concurrency` | `1` | How many exports run at the same time (per api process). Takes effect on restart |
| `public_link` | `true` | Whether public links (links that open without signing in) are allowed. With `false`, no new ones can be made and existing ones don't open |
| `public_link_role` | None | In strict mode, the role that decides which layers public links show (a name from roles in `db.yaml`). In strict mode without it, public links can't be made and existing ones don't open |

## 9. Error reports

| Key | Default | What it does |
|---|---|---|
| `error_report.send` | `off` | `off` (only record) or `users` (users can review the contents and send them) |
| `error_report.endpoint` | kazamap's endpoint | Where to send (`https://` only) |
| `error_report.public_key` | None | The public key of your own endpoint (PEM, RSA 3072-bit). Only when it is written, the contents are encrypted before sending |
| `error_report.retention_days` | `90` | Days to keep local records (from the last time the error happened) |

## 10. Transactions

Time limits for each kind of work kazamap runs on the database. They are there to stop runaway work, not as a permission boundary.

Each section takes these 4 keys. Values are passed to PostgreSQL's settings as they are (strings with units like `"120s"` or `"5min"`; a number means milliseconds).

- `statement_timeout`: the time limit for one statement
- `lock_timeout`: the time limit for waiting on locks
- `idle_in_transaction_session_timeout`: the time limit for doing nothing inside a transaction
- `client_connection_check_interval`: how often to check that the connection is still alive (PostgreSQL 14 and later only)

```yaml
transaction:
  query:
    statement_timeout: 60s
```

| Key | Default (statement_timeout / lock_timeout) | What it does |
|---|---|---|
| `transaction.scan` | 120s / 3s | Rescanning the table list |
| `transaction.scan.sample_statement_timeout` | `2s` | The limit for the query in a rescan that looks at one row to find the coordinate system |
| `transaction.meta` | 5s / 1s | Changing a table's display name and the like |
| `transaction.rows` | 10s / 1s | Reading rows of the table (100 rows at a time) |
| `transaction.rows.count_statement_timeout` | `1s` | The limit for counting rows. Beyond it, an estimate is used |
| `transaction.rows.sample_statement_timeout` | `3s` | The limit for the sample table in the Data section |
| `transaction.edit` | 10s / 1s | Saving direct edits in the table |
| `transaction.query` | 30s / 1s | Running the query tab |
| `transaction.refresh` | 30min / 5s | Refreshing materialized views |
| `transaction.refresh.max_concurrent` | `2` | How many refreshes can run at the same time (per api process). `0` runs none |
| `transaction.ingest` | 60min / 5s | Writing imports |
| `transaction.geometry` | 60min / 5s | Adding a geometry column to an imported table afterwards |
| `transaction.schedule_run` | 10s / 1s | Queuing one scheduled run |
| `transaction.layer` | 10s / 1s | Saving and deleting layers |
| `transaction.map` | 5s / 1s | Saving and deleting maps |
| `transaction.stats` | 5s / 1s | Aggregates for layer color classes, and column lists |
| `transaction.export` | 0 (no limit) / 10s | Data exports. To stop one, cancel the job |
| `transaction.advisory_lock_class` | Derived from kazamap's schema | The first argument of the advisory locks used for exclusion. Write it only when it collides with another app. Takes effect on restart |
