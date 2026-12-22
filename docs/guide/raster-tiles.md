# Image tiles and the feature-info API

> For: anyone who wants to show a kazamap layer or map in Leaflet, OpenLayers, QGIS, ArcGIS or another site, without MapLibre or vector tiles. Also for the admin who decides whether kazamap draws images at all.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/raster-tiles.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. What you get

kazamap draws its vector tiles into PNG or WebP images on the server, with the style you saved. An XYZ image URL works in nearly every map tool: paste it in and the layer shows up, with no style, fonts or sprites to hand over.

- **A layer**: one layer as transparent images
- **A map**: every layer on a map (in its order, visibility and opacity, without the basemap) as one transparent image
- **Feature info**: send a point and get back the attributes of the features drawn there (like WMS GetFeatureInfo)
- **Seeding and files**: draw the images ahead of time into the cache, S3 or a directory, or into one PMTiles file you can hand to someone

Images are drawn by the `render` container. If your setup does not start it (the compose builder's "Raster tiles" set to off), the image URLs return 501 and the screen shows no image options. Vector tiles keep working either way.

## 2. Getting the URL

Open the menu of a layer, or of a map in the map list, and choose **Share** → **Image tile URL**. Pick the format, resolution and colors, then copy.

```
https://map.example.org/tiles/<layer_id>/{z}/{x}/{y}.png
https://map.example.org/maps/<map id>/{z}/{x}/{y}@2x.webp
https://map.example.org/tiles/<layer_id>/{z}/{x}/{y}.png?colors=64
```

| Option | Values | Notes |
|---|---|---|
| Format | `.png`, `.webp` | No JPEG: images have transparent backgrounds |
| Resolution | none (256 px), `@2x` to `@4x` | For high-density screens. Leaflet's `{r}` turns into `@2x` on those screens |
| Colors | `?colors=2` to `256` (PNG only) | Fewer colors make smaller files |

- **Anyone with the URL can view the images**, without signing in, like the vector tile URL. To limit who can see them, put authentication or network rules in front of kazamap
- The map id in the URL is not the map's own id, so people who can open the map in kazamap cannot guess it (an admin setting can change this). **Regenerate URL** makes a new one; the old URL stops working
- **A map image does not follow layer edits by itself.** When layer data changes, the map images stay as they were until the map is saved again or someone presses **Refresh images** in the same dialog. Layer images follow the layer at once
- In strict mode, a layer whose DB role cannot be served returns 403, and so does a map that contains such a layer (the whole map, so no image with a missing layer is cached)

## 3. Pasting it into other tools

**Leaflet**

```js
L.tileLayer("https://map.example.org/maps/<map id>/{z}/{x}/{y}{r}.png", {
  attribution: "…",   // see §6
}).addTo(map)
```

**OpenLayers**

```js
new ol.layer.Tile({
  source: new ol.source.XYZ({
    url: "https://map.example.org/maps/<map id>/{z}/{x}/{y}.png",
    crossOrigin: "anonymous",
  }),
})
```

**QGIS**: in the Browser panel, right-click **XYZ Tiles → New Connection**, paste the URL, and add it to the project.

**ArcGIS**: add it as a web tile layer. ArcGIS writes the placeholders as `{level}/{col}/{row}`, so change `{z}/{x}/{y}` to that.

**MapLibre GL JS**: a `raster` source with `tiles: [url]` and `tileSize: 256`. If you can use vector tiles there, the vector tile URL and the exported style ([Layers](layers.md) §7) look sharper.

The tile server sends `Access-Control-Allow-Origin: *` on image and feature-info URLs, so pages on other sites can read them (OpenLayers' `crossOrigin`, `fetch`).

## 4. The feature-info API

```
GET /tiles/<layer_id>/features?lng=&lat=&z=      a layer
GET /maps/<map id>/features?lng=&lat=&z=         a map (the same id as its image URL)
GET /tiles/<layer_id>/<z>/<x>/<y>/features       every feature in one tile
GET /maps/<map id>/<z>/<x>/<y>/features
```

```json
{ "result": true, "features": [ { "layer_id": "my-trees", "properties": { "name": "…" }, "geometry": null } ] }
```

| Parameter | Default | Meaning |
|---|---|---|
| `lng`, `lat` | required | The point clicked. Longitudes past ±180 are wrapped (a map scrolled across the date line) |
| `z` | required | The map's zoom, decimals allowed, in 256 px tiles (Leaflet and OpenLayers zooms as they are; **add 1 to a MapLibre zoom**) |
| `radius` | `5` | How far from the point counts as a hit, in screen pixels (0 to 16). The drawn size of circles and lines is added on top |
| `geometry` | off | `true` returns the shape (GeoJSON, longitude/latitude), clipped to the tile and simplified |
| `distance` | off | `true` or `m` adds the distance in meters, `px` in screen pixels. Inside a polygon it is `-1` |
| `all` | off | `true` returns features the style hides (visibility, zoom range, filter) as well |
| `q_xxx` | — | A layer's query parameter, the same as on its tile URL |

- Pixels are CSS pixels, so a phone's screen density doesn't make the hit area tiny
- Only features drawn on the image are returned by default
- A map lists its layers from the top. Within a layer the nearest feature comes first, features under the point first of all
- Attributes are what the vector tile already carries; nothing new is exposed. Shapes and distances come from the simplified tile, so they are rough at low zooms
- Wrong parameters answer 422 `invalid_parameter`. A map with no images yet answers 404 `no_style`

Leaflet example:

```js
map.on("click", async e => {
  const u = new URL("https://map.example.org/maps/<map id>/features")
  u.search = new URLSearchParams({ lng: e.latlng.lng, lat: e.latlng.lat, z: map.getZoom() })
  const { features } = await (await fetch(u)).json()
  if (features.length) { L.popup().setLatLng(e.latlng).setContent(features[0].properties.name ?? "").openOn(map) }
})
```

## 5. Drawing ahead of time and handing over files

- **Seed** (the layer's or map's seed dialog, format PNG or WebP): draws a range and zooms ahead of time. Into the cache, the image URLs above answer at once. Into S3 or a directory, each run goes to its own folder and a fixed `latest….json` (TileJSON) points at the newest one (not for a seed with `q_xxx` query parameters), so the files can be served from a CDN without kazamap
- **PMTiles** (the export dialog, format PNG or WebP): one file with the images for a zoom range. Anyone can open it in a tool that reads PMTiles
- **Automatic**: a layer can seed images, or export image PMTiles, every time its cache is rebuilt or its style changes
- Images cannot be over-zoomed like vector tiles: each zoom level is 4 times the tiles of the one below. Seed up to the zoom people need; tiles above it are drawn when asked for

## 6. Things to know

- **Credits are not drawn on the image.** Show the source credit yourself (the `attribution` of Leaflet and others). kazamap writes it to the `tiles.json` of a seed and an `ATTRIBUTION.txt`
- Images are drawn with the style that was saved. After a style change the image URLs show the new style at once, and automatic seeds and exports run again. Files you seeded or exported by hand to S3, a directory or PMTiles stay as they were: seed or export again, or make it automatic
- **On `localhost` or a private address, images with labels return 502 until you add one setting.** The tile server fetches the label fonts from the address you open kazamap with, and for safety it does not fetch from `localhost` or private addresses (`192.168.x.x`, `10.x.x.x` and so on). Write that address and the address inside Docker in `stack/.env`, as `opened address=inside address`, then run `docker compose up -d` in `stack/`. Separate several pairs with commas

  ```
  RENDER_ASSET_ORIGINS=http://localhost:8080=http://webui:80
  ```

  Vector tiles and the map on the screen work without it
- Labels near tile edges can still be cut in rare cases. A wider `RENDER_MARGIN` makes it rarer (and drawing slower)
- kazamap does not serve WMS or WMTS, and does not make single snapshot images of an area yet
- Drawing needs memory: the `render` container uses about 300–700 MB per thread
