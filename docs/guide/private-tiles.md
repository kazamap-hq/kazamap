# Private layer tiles in strict mode (signing keys and CDN)

> For: the person who runs kazamap in strict mode (`sql_mode: strict`) and wants the tiles of a layer to be readable only by the people who may see that layer, and anyone who puts a CDN in front of tile-server.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/private-tiles.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> **This is a security setting: have a person review your configuration before production**

---

## 1. What it does

Without this setting, the tiles of every layer are served without sign-in: anyone who knows a layer's URL can read it. When **both** of these hold, tile-server asks for a signed grant before it serves a layer's tiles:

- the database (or the `servers.yaml` tenant) is in strict mode (`sql_mode: strict`), and
- tile-server has a verification key (`TILE_VERIFY_KEYS`, §2).

Each layer is then **private** (the default) or **public**:

| | private (default) | public |
|---|---|---|
| Tiles (`/tiles/…`, vector and raster) | grant required | served as before |
| PMTiles of the layer (`/pmtiles/<layer_id>/…`, including `latest`) | grant required | served as before |
| Map images (`/maps/…`, `/pmtiles/_maps/…`) | grant required when any layer on the map is private | served as before |

Not covered (served as before): imported raster files (`/cogs/…`), fonts and sprites (`/render/…`), and anything written to an external destination (§5).

- A grant is a short string `kzt1.…` that says "this layer, until this time" and nothing else (not who asked). It is passed as `?t=<grant>` in the URL or as `Authorization: Bearer kzt1.…`.
- The api issues grants (`POST /api/tile_tokens`) to signed-in users and API keys for the layers they may see (owner, admin, shared with them, layers on a map shared with them; in strict mode checked with the viewer's current role). **The kazamap screen does this by itself**: users notice nothing.
- People who open a public link do not sign in and get no grant. kazamap makes the layers a public link shows public (§3).
- tile-server's admin key (`TILE_SERVER_API_KEY`, or the tenant's key) passes without a grant.
- In simple mode, or without a verification key, nothing changes: all tiles are served without sign-in.

## 2. Keys

The api signs grants with a **private key**; tile-server checks them with the matching **public key** only. A leaked tile-server (or its environment) cannot be used to make grants.

### 2.1 Make a key pair

```bash
docker compose exec api kazamap tile-token keygen
```

It prints `TILE_SIGN_KEY=…` (private) and `TILE_VERIFY_KEYS=…` (public), with the key id (`kid`). The pair is shown only once and is not logged (the audit log records the `kid` only). It does not read or change the database or the settings.

### 2.2 Where to put them

| Variable | Goes to | Notes |
|---|---|---|
| `TILE_SIGN_KEY` | **api only** | The private key. Never give it to tile-server (tile-server warns `[SECURITY]` at startup if it sees one) |
| `TILE_VERIFY_KEYS` | **tile-server only** | Public keys. PEM blocks one after another, or base64 values separated by commas, spaces or new lines. List several while rotating (§2.4) |
| `TILE_TOKEN_BUCKET_SECONDS` | api (optional) | 60–3600, default 600. See below |

- With the bundled compose, put both in `stack/.env`; compose passes each one only to its own service. If tile-server runs on another host, put only `TILE_VERIFY_KEYS` there.
- **Set both, or neither.**
  - Only `TILE_VERIFY_KEYS`: tile-server asks for grants but the api issues none, so **private layers are not shown at all** (403).
  - Only `TILE_SIGN_KEY`: the api issues grants but tile-server does not ask for them, so **nothing is protected**.
- Both are read once; restart api and tile-server after changing them.
- `TILE_TOKEN_BUCKET_SECONDS`: every grant ends on the same boundary, so everyone who may see a layer gets the **same** grant (the same URL) and a CDN can share one cached copy. A grant is usable for 1–2 × this value. Longer means more CDN hits; shorter means a grant handed to someone else stops working sooner. tile-server refuses grants that end more than about 2 hours ahead, whatever the api says.
- One `TILE_VERIFY_KEYS` covers every tenant of a tile-server (`servers.yaml`). A grant names its tenant and does not work for another one; the gate is on only for tenants in strict mode.

### 2.3 Check

- tile-server's startup log shows one line with the `kid` of each key. A key that cannot be read shows `[CONFIG]` in red; then **private layers are not served (503 `invalid_config`)** — tile-server does not fall back to serving them without a grant. Public layers and the admin key still work.
- Request a tile of a private layer without `?t=`: it should be 403 with `tile_token_required`. Open the same layer in kazamap: the tiles should show (their URLs carry `?t=`).

### 2.4 Rotating the keys

1. `kazamap tile-token keygen` for a new pair.
2. On tile-server, list the new public key **in front of** the old one (`TILE_VERIFY_KEYS=<new>,<old>`) and restart tile-server.
3. On api, replace `TILE_SIGN_KEY` with the new private key and restart api.
4. Wait until the grants signed with the old key have expired (2 × `TILE_TOKEN_BUCKET_SECONDS`; 20 minutes with the default), then remove the old public key and restart tile-server.

If the private key has leaked, do steps 1–3 and remove the old public key **at once** instead of waiting. Grants signed with it stop working; the screen notices the 403 and asks for a new grant by itself.

## 3. Making a layer public or private

- Layer menu (⋮) → **Share** → **Make tiles public** / **Make tiles private again**. Shown in strict mode to the layer's owner and admins (API: `PUT /api/layers/<uid>/visibility` with `{ "visibility": "public" | "private" }`). Making a layer public asks for confirmation: anyone who knows its URL can then read it without signing in.
- **Public links** make the layers they show public (for a map link, every layer on the map, whoever owns it). Layers placed on the map later become public when the map is saved.
- **Stopping a public link keeps the layers public.** Tick **Make the tiles of … private again** in the stop dialog (API: `make_private: true`) to make them private again. Layers that another live public link still shows stay public.
- **Choose the columns the tiles carry.** By default the tiles of a saved layer carry every column of its data that the owner can read, so a public layer gives all of them to anyone. Layer menu (⋮) → **Tiles** → **Columns in tiles** (owner and admins, in either mode) lets you keep only the columns you choose: the values of the others are not in the tiles. Shapes are always included. The **Make tiles public** confirmation and the public link dialog list the columns anyone will be able to read, with **Narrow the columns**. Leaving out a column the style uses makes those colors or labels disappear from the map (you get a warning, nothing is blocked). Tiles handed out before you narrowed the columns are not taken back (below).

**Going back to private does not take back what was already handed out.** While a layer was public, its tiles were served without a grant and with the usual cache headers: a URL with the current `?v=` (what the screen uses) may be kept by browsers and CDNs **for up to a year**, other URLs for 60 seconds. After making a layer private:

- purge that layer's paths (`/tiles/<layer_id>/*`, `/pmtiles/<layer_id>/*`) on your CDN;
- what browsers (and anyone who saved the tiles) already have cannot be removed. Do not make public what you may need to take back.

## 4. Behind a CDN

### 4.1 Put `t` in the cache key

**Include the query string `t` in the CDN's cache key** (the simplest is to include all query strings: `v`, `t` and the layer's filter parameters).

- **What goes wrong otherwise**: if the CDN forwards `t` to tile-server but does not key on it, the first person with a valid grant puts the private tile in the cache under a URL without `t`, and the CDN then serves it to anyone — without a grant, or with an expired one.
- If the CDN does not forward `t` at all, every private tile is 403.

tile-server marks responses so a CDN that follows the headers keeps nothing longer than it should:

| Request | `Cache-Control` of the response |
|---|---|
| public layer | as before (`public, max-age=31536000, immutable` with the current `?v=`, otherwise `public, max-age=60, must-revalidate`) |
| private layer with `?t=` | `public`, `max-age` no longer than the grant's remaining time, **no** `immutable` |
| private layer with `Authorization: Bearer kzt1.…`, or the admin key | `private` (not for shared caches) |
| refused (403, 503) | `no-store` |

Because everyone gets the same grant within a bucket (§2.2), keying on `t` still lets users share the CDN cache.

### 4.2 `Authorization` header

The kazamap screen only uses `?t=`. If your own apps send `Authorization: Bearer kzt1.…`, the CDN must forward that header to tile-server. On CloudFront, either add `Authorization` to the cache policy's headers, or use the `AllViewer` origin request policy (it forwards the header without putting it in the cache key). With neither, CloudFront drops the header and the tile is 403 (confirmed on CloudFront). Those responses are `private` and are not shared.

### 4.3 Everything else stays

Keep `Accept-Encoding` in the cache key as before, and rate-limit `/tiles` in front of kazamap as before (kazamap does not limit request volume).

## 5. What the gate does not cover

- **External destinations** (`destinations.yaml`: S3, directories) for seeds and PMTiles. What is written there is outside tile-server: anyone who can reach that URL can read it, private layer or not. Protect it where it is served (S3 bucket policy, CloudFront signed URLs or cookies, the web server in front of the directory). The `download` destination is different: only the requester and admins can download through the api.
- **Your own apps** (an exported style, a copied tile URL, QGIS). For a private layer they get 403. Either make the layer public, or have the app get grants itself: `POST /api/tile_tokens` with an API key and `{ "layer_ids": ["<layer_id>", …] }` (up to 200), append `?t=<grant>` (or send it as `Authorization: Bearer`), and ask again before `exp`.
- **Map images** (`map:<public_id>`): the api does not issue grants for them yet (the screen does not use them). With a private layer on the map, the map image is served only with the admin key.
- Imported rasters (`/cogs/…`) and fonts and sprites (`/render/…`): served without sign-in as before.
- Simple mode: no gate (in simple mode the database role is not a boundary).

## 6. Common errors

| What you see | Cause | Fix |
|---|---|---|
| Private layers show nothing; tiles are 403 `tile_token_required` | The request had no grant: `TILE_SIGN_KEY` is missing on api, or a CDN/proxy dropped `t` | Set `TILE_SIGN_KEY` (§2.2); forward `t` (§4.1) |
| 403 `tile_token_invalid` | The key pair does not match (api signs with a key tile-server does not list), the grant is for another layer or tenant, or it was changed | Check the `kid` in both logs; list the right public key (§2.4) |
| 403 `tile_token_expired` | The grant is past `exp` (a cached page, a CDN keeping it too long, a clock far off) | The screen asks again by itself. Your own apps must ask before `exp` |
| All private layers are 503 `invalid_config` | `TILE_VERIFY_KEYS` cannot be read | Fix the value (startup log `[CONFIG]`) and restart tile-server |
| `POST /api/tile_tokens` is 503 `invalid_config` | `TILE_SIGN_KEY` cannot be read | Fix the value and restart api |
| Someone without access sees a private layer through the CDN | `t` is not in the cache key | §4.1, then purge the layer's paths |
