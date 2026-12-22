# API reference

> For: anyone who uses kazamap from a program with an API key.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/api-reference.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `api/src/service/*.ts` (routes), `api/src/gateway/auth.ts` (authentication), `api/src/manager/api_gateway.ts` (response shape).
> This guide lists only the routes kazamap promises as its public API: the routes the MCP tools call, tile grants, imports, scheduled imports and data exports. Other routes exist for the screens and may change without notice.
> The golden test `api/test/golden/api_reference.ts` checks the "Method and path" tables against the api definitions (the route exists, it accepts an API key, and the "Writes" column matches readOnly).
> While kazamap is at v0.x, compatibility is not promised.

---

## 1. Introduction

Much of what you can do in the kazamap screens you can also do from a program with an API key. The API lives at the screen's URL followed by `/api` (for example `https://map.example.com/api/tables`).

Create an API key in **My account → API keys** ([My account](personal-settings.md) §6). A call made with a key has the same permissions as the key's owner.

## 2. Making calls

### 2.1 Sending the API key

Send the key in the `Authorization` header, after `Bearer`.

```bash
curl -H "Authorization: Bearer kz_XXXXXXXX" https://map.example.com/api/tables
```

- Calls with a key need no CSRF header
- If the key is invalid, revoked or expired, the API returns 401 with no body
- If the key's owner is suspended, the API returns 403 (`reason` is `user_disabled`)

### 2.2 The key's role and writes

- The database role is fixed to the role chosen when the key was created. Switching roles in the screens does not change the key's role. `GET /auth/roles` tells you the current role
- A key created without a role (in simple mode, when the owner has no role) runs with the owner's default role
- An administrator's key can do everything an administrator can on the routes in this guide. Routes for the screens, such as user management, part of the system settings and issuing API keys, return 403 (`reason` is `api_key_not_allowed`) even for an administrator's key
- In **strict mode**, a key that was not allowed to write when it was created gets 403 (`reason` is `api_key_write_not_allowed`) on routes that change data or kazamap's definitions (those marked ✓ under "Writes" in the tables below). In simple mode, a key can write whatever its owner can
- SQL that writes (§5.1) is separate: even in simple mode, it runs only with a key that was allowed to write when it was created (administrators' keys included)

### 2.3 Response shape

On success, the API returns `result: true` and the results in the array `rows`. Routes that return a single item put it first in `rows`.

```json
{ "result": true, "rows": [ { "uid": "…", "name": "…" } ] }
```

On failure, it returns `result: false` with where it failed (`position`) and why (`reason`). Besides HTTP statuses such as 400, 403, 404 and 409, **the API can return `result: false` with status 200**, so check `result` as well.

```json
{ "result": false, "rows": [], "position": "QUERY", "reason": "not_a_query", "message": "…" }
```

| Status | Meaning |
|---|---|
| 401 | No key, or an invalid key (no body) |
| 403 | Not permitted (tell the cases apart by `position` and `reason`) |
| 404 | No such route, the target was not found, or you may not see it |
| 409 | Someone changed it first (`conflict`), it has already finished (`already_finished`), and so on |
| 500 | An error inside kazamap |

## 3. You and the settings

| Method and path | Writes | What it does |
|---|---|---|
| `GET /auth/me` | | Your information (uid, name, kazamap role (`admin` or `user`) and so on. The database role is not included) |
| `GET /auth/roles` | | The database roles you can use. Called with a key, it returns the key's role. For a key not allowed to write in strict mode, it also includes `read_only: true` |
| `GET /system/map` | | The map settings (basemaps, fonts, where tiles are fetched from) |

## 4. Tables and rows

| Method and path | Writes | What it does |
|---|---|---|
| `GET /tables` | | The tables you can see |
| `POST /tables/scan` | ✓ | Read the database again and refresh the list of tables |
| `GET /tables/:uid` | | A table's details (columns, display name, coordinate system and so on) |
| `PUT /tables/:uid` | ✓ | Change the display name, group, tags, whether it is hidden, key columns, column display names and so on (only the fields you send. §4.2) |
| `GET /tables/:uid/rows` | | Read rows, 100 at a time (§4.1) |
| `GET /tables/:uid/rows/:key` | | Read one row (the form of `:key` is in §4.1) |
| `GET /tables/:uid/rows/:key/geom/:column` | | Read one row's geometry as GeoJSON for editing (longitude/latitude) |
| `POST /tables/:uid/rows` | ✓ | Add, change and delete rows (the body's `inserts`, `updates` and `deletes`, in one transaction) |
| `GET /tables/:uid/refresh` | | The refresh status of a materialized view |
| `POST /tables/:uid/refresh` | ✓ | Refresh a materialized view (returns 202 and runs in the background) |

### 4.1 Reading rows

`GET /tables/:uid/rows` takes these query parameters to choose what to read.

| Query | What it does |
|---|---|
| `block` | Which block of 100 rows (from 0) |
| `sort`, `dir` | The column to sort by and the direction (`asc` or `desc`; default `asc`) |
| `filter` | A JSON array of filters (up to 20; only rows that match all of them). Example: `[{"column":"pref","op":"in","values":["13"]}]` |
| `after`, `before` | Pass the `last_key` of the previous 100 rows, or the `first_key` of the next 100 rows, to read on |
| `total=1` | Also count the rows (an estimate when they cannot all be counted) |
| `sample=1` | Read only 5 rows |

- The `op` of a `filter` is one of `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `contains`, `starts_with`, `is_null`, `not_null`, `in` and `not_in`. `in` and `not_in` take `values` (an array of strings); the others take `value` (a string)
- The first item of `rows` in the response holds the columns (`columns`), the values as an array of arrays (`data`), the row keys (`keys`) and so on
- A row key is a JSON array of the key columns' values as strings (for example `["123"]`). URL-encode it and put it in the `:key` of `GET /tables/:uid/rows/:key`. For a table, the key is the primary key; if there is none, a NOT NULL UNIQUE column; if there is none of those either, the row's position (`ctid`). For a view, it is the key columns chosen in the table's details. On a view with no key columns chosen, reading one row and `after`/`before` are not available

### 4.2 Optimistic locking

A `PUT` that changes a table, a layer or a map takes, in its body, the version you read (`base_updated_at` for a table, `base_created_at` for a layer or a map). Without it you get 400 (`invalid_body`); if someone else changed it in the meantime, 409 (`conflict`). On 409, read it again and send again.

## 5. Queries

| Method and path | Writes | What it does |
|---|---|---|
| `POST /queries/run` | | Run one SQL statement (§5.1) |
| `POST /queries/parse` | | Check the number of statements and syntax errors without running the SQL |
| `POST /queries/layer` | ✓ | Save SQL as a query layer |

### 5.1 Running SQL

```bash
curl -X POST -H "Authorization: Bearer kz_XXXXXXXX" -H "Content-Type: application/json" \
  -d '{"sql":"SELECT name, ST_AsText(geom) FROM public.stations","limit":1000}' \
  https://map.example.com/api/queries/run
```

| Body | What it does |
|---|---|
| `sql` | One statement only |
| `limit` | The most rows to return (100–10000; default 1000) |
| `offset` | Rows to skip from the start (0–9999) |
| `sort` | The column to sort the result by (`{"column": column position, "desc": true}`) |
| `search_path` | An array of schema names as strings (for example `["public"]`. Omit it for the connection's default. Names starting with `pg_` are not allowed) |
| `read_only` | If `true`, nothing but SELECT runs, even for someone allowed to write (it fails with `not_a_query`) |

- The result rows are in `rows` of the first item of the response's `rows`
- The size limit of the result is `query.max_result_bytes` ([Configuration reference](config-reference.md) §4)
- SQL that writes runs only when all of these hold. Otherwise nothing but SELECT runs
  - kazamap is in simple mode (in strict mode, SQL is always read-only)
  - `sql_write_access` is not `none`, and you are an administrator or someone the administrator allowed to write ([Configuration reference](config-reference.md) §4)
  - The key was allowed to write when it was created

## 6. Layers, maps and sharing

| Method and path | Writes | What it does |
|---|---|---|
| `GET /layers` | | The saved layers |
| `GET /layers/:uid` | | One layer (including its style and tile URL) |
| `GET /layers/:uid/style.json` | | A layer as a MapLibre style (§6.1) |
| `GET /layers/:uid/style.json5` | | The same, with its layers in kazamap format (§6.1) |
| `GET /layers/:uid/columns` | | A layer's columns |
| `POST /layers` | ✓ | Create a layer (from a table if `source.kind` is `table`, from SQL if it is `query`) |
| `POST /layers/:uid/duplicate` | ✓ | Duplicate a layer |
| `PUT /layers/:uid` | ✓ | Change the name, tags, style and so on (§4.2) |
| `DELETE /layers/:uid` | ✓ | Delete a layer |
| `GET /layers/:uid/share` | | Who a layer is shared with (the owner and administrators only) |
| `GET /layers/:uid/share/public` | | The state of a layer's public link (the owner and administrators only) |
| `GET /maps` | | The maps |
| `GET /maps/:uid` | | One map |
| `GET /maps/:uid/style.json` | | A map as a MapLibre style (§6.1) |
| `GET /maps/:uid/style.json5` | | The same, with its layers in kazamap format (§6.1) |
| `POST /maps` | ✓ | Create a map |
| `PUT /maps/:uid` | ✓ | Change a map (§4.2) |
| `DELETE /maps/:uid` | ✓ | Delete a map |
| `GET /maps/:uid/share` | | Who a map is shared with (the owner and administrators only) |
| `GET /maps/:uid/share/public` | | The state of a map's public link (the owner and administrators only) |
| `GET /shares/users` | | Candidates to share with (`?q=` takes at least 2 characters of a name or email address; up to 10) |
| `GET /rasters` | | The imported images (everyone's) |

The routes that change sharing are not part of this guide. To change sharing, use the screens (the MCP tool `draft_share` makes a draft that opens the sharing screen).

### 6.1 Reading a layer or a map as a style

`style.json` is the saved layer or map as a MapLibre style. It is the same as MapLibre in Export style ([Layers](layers.md) §7), with the default choices: a map includes its basemap, a layer does not. The response is the style itself, not wrapped in `rows`, so a map library can read the URL.

`style.json5` is the same style for people and for `@kazamap/style`: the layers are in kazamap format, and there are comments. A map library cannot read it as is.

- Notes about the style, such as a layer that was left out, are in `metadata["kazamap:export"].issues`, and in the comments at the top of `style.json5`
- The tile and font URLs start with the address of the kazamap screen. If it is not set you get 409 (`public_url_required`) ([The address of the kazamap screen](public-url.md))
- A layer shared with the SQL hidden gives 403 (`sql_hidden`)
- In strict mode, tiles of a private layer need permission of their own, also when the style can be read ([Private tiles](private-tiles.md))

Do not put an API key in a web page to read these: everyone who opens the page can take the key. For a page anyone can open, use a public link ([Sharing](sharing.md) §5.3), which needs no key.

## 7. Imports

| Method and path | Writes | What it does |
|---|---|---|
| `POST /imports` | ✓ | Import a file (§7.1) |
| `GET /imports` | | Your imports (newest first, up to 100) |
| `GET /imports/:id` | | An import's status, progress and errors |
| `DELETE /imports/:id` | ✓ | Cancel an import (409 if it has finished) |
| `GET /imports/targets` | | The schemas you can import into, the import limits and so on |
| `GET /imports/plan_schema` | | The JSON Schema of the import settings (Plan) |
| `POST /imports/inspect` | | Look into what is at a URL (CKAN resources, ArcGIS layers, WFS types and so on) |
| `POST /imports/try_date_format` | | Try a date format on values |
| `GET /imports/schedules` | | The scheduled imports (everyone's for administrators. `?mine=1` for your own only) |
| `GET /imports/schedules/:id` | | One scheduled import |
| `POST /imports/schedules` | ✓ | Register a scheduled import |
| `PUT /imports/schedules/:id` | ✓ | Change a scheduled import |
| `DELETE /imports/schedules/:id` | ✓ | Delete a scheduled import |
| `POST /imports/schedules/:id/run` | ✓ | Run it once now (paused scheduled imports run too. 409 if the previous run has not finished) |
| `GET /imports/schedules/:id/runs` | | The runs of a scheduled import (newest first. `?limit=` defaults to 20, up to 100) |

### 7.1 Importing a file

Send `multipart/form-data` with `plan` (the import settings as JSON) first and `file` after it. If `file` comes first, you get 400. When the import is accepted, the API returns 202 and `import_id`, and the import runs in the background. Check its status with `GET /imports/:id`.

```bash
curl -X POST -H "Authorization: Bearer kz_XXXXXXXX" \
  -F 'plan={"version":1,"kind":"table","source":{"type":"upload","filename":"stations.csv"}, … }' \
  -F 'file=@stations.csv' \
  https://map.example.com/api/imports
```

- The Plan follows the JSON Schema from `GET /imports/plan_schema`. Every Plan needs `version`, `kind` (`table`, `raster`, `split` or `create`) and `source`
- Importing from a URL or from open data (`source.type` is `url` or `scenario`), and a `kind` of `split` or `create`, need no file. Send `{ "plan": { … } }` with `Content-Type: application/json`
- The most you can send at once is `import.max_upload_bytes` (default 1 GB). Put larger files at a URL and import from the URL

## 8. Data exports

| Method and path | Writes | What it does |
|---|---|---|
| `POST /exports` | | Start an export (§8.1) |
| `GET /exports` | | Your exports (newest first, up to 50) |
| `GET /exports/:uid` | | An export's status |
| `GET /exports/:uid/file` | | The finished file (409 if it is not ready; 410 if it has expired, failed or been cancelled) |
| `DELETE /exports/:uid` | ✓ | Cancel an export (409 if it has finished) |

### 8.1 Starting an export

```json
{
  "source": { "kind": "table", "table_uid": "…" },
  "format": "gpkg"
}
```

- `source.kind` is one of these
  - `table`: a table (`table_uid`; also `filter`, `sort`, `dir` and `columns`)
  - `query`: SQL (`sql`; also `search_path`)
  - `layer`: a saved layer (`layer_uid`)
- You can also pass an area (`area`) and per-format settings (`options`)
- `format` is one of `csv`, `tsv`, `xlsx`, `ods`, `json`, `parquet`, `geojson`, `geojsonseq`, `shp`, `gpkg`, `fgb`, `geoparquet`, `kml`, `gml`, `gpx`, `dxf`, `tab`, `filegdb`, `spatialite` and `pgdump`
- When the export is accepted, the API returns 202 and `export_id`. When it is done, get it with `GET /exports/:uid/file`. The file is deleted after `data_export.ttl_hours` (default 24 hours)

## 9. Tiles and drafts

| Method and path | Writes | What it does |
|---|---|---|
| `POST /tile_tokens` | | Issue grants for the tiles of private layers (§9.1) |
| `PUT /ai/drafts/:uid` | | Save a draft (an import, SQL, a style, row changes or sharing. The caller chooses `:uid`. The user runs it in the screens. It changes no data, so keys without write permission can save drafts too) |

### 9.1 Getting tiles

The tile URL is in the response of `GET /layers/:uid` (`/tiles/<layer id>/{z}/{x}/{y}.pbf`). In simple mode, you can fetch it as is.

Private layers in strict mode need a grant. Send `{ "layer_ids": ["…"] }` (1–200 ids) to `POST /tile_tokens`, and it returns a grant per layer (`tokens`) and a shared expiry (`exp`, in UNIX seconds). Layers you may not see are left out of `tokens`. When no grant is needed (in simple mode, for example), it returns `required: false`. Pass the grant as `?t=<grant>` or `Authorization: Bearer <grant>` when you fetch tiles. For details, see [Private layer tiles](private-tiles.md).
