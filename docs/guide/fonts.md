# Adding fonts

> For: administrators who want map text in fonts that are not in the kazamap image (for example Chinese or Korean glyphs), and anyone running kazamap on a closed network.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/fonts.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. How fonts work in kazamap

Map text is drawn from font files in the pbf format (glyphs that MapLibre and the image tiles read). kazamap does not use the fonts installed on the viewer's computer, so text looks the same everywhere.

- **Built-in fonts**: put into the kazamap image when it is built (Noto Sans, and the fonts of the region packs in the build, such as Noto Sans CJK JP for Japan)
- **Added fonts**: added later by an administrator, without rebuilding the image. They are kept in the `font_store` volume and served before the built-in ones

Kanji share the same Unicode code points across Chinese, Japanese and Korean, but their shapes differ by region. To show Simplified Chinese shapes, for example, add a font made for it (such as Noto Sans CJK SC).

## 2. Adding a font

Upload the zip in **System settings** → **Countries/regions and map** → **Fonts** → **Add from a zip** (guide "System settings" §8.5), or choose it under "Add other fonts?" in the setup screen. The font can then be picked for layer labels.

Only administrators can add and delete fonts (API keys cannot). The API is `POST /api/system/fonts` with the zip as the request body (`Content-Type: application/zip`; `?label=` sets the display name) and `DELETE /api/system/fonts/<id>`.

## 3. The shape of the zip

```
Noto Sans CJK SC Regular/0-255.pbf
Noto Sans CJK SC Regular/256-511.pbf
...
Noto Sans CJK SC Bold/0-255.pbf
...
LICENSE.txt
kazamap-font.json        (optional)
```

- **One directory per font (fontstack)**, named after the font, with the pbf files of each range (`<number>-<number>.pbf`). `0-255.pbf` is required. The name may contain letters, digits, spaces, `-` and `_`
- **The full license text** (`LICENSE.txt`, `LICENSE`, `OFL.txt` and similar), at the top or inside a font directory
- **Nothing else**: any other file (HTML, scripts, deeper directories, paths with `..`) makes kazamap reject the whole zip. Files that macOS adds (`__MACOSX`, `.DS_Store`) are ignored
- **Limits**: the zip up to 512 MB, up to 16 fonts, up to 256 pbf files and 128 MB per font, each pbf up to 4 MB
- **No duplicates**: a font whose name is already in the image or in another added font is not accepted. Delete the old one first

### 3.1 kazamap-font.json

Optional. Without it, the ID is `custom_` plus the first 8 hex digits of the zip's SHA-256, the display name is the first font's name, and fonts with `Regular` in their names come first.

```json
{
  "id": "noto_sans_cjk_sc",
  "label": { "en_US": "Noto Sans CJK SC (Simplified Chinese)", "ja_JP": "Noto Sans CJK SC（簡体字）" },
  "fonts": ["Noto Sans CJK SC Regular", "Noto Sans CJK SC Bold"],
  "license": "OFL-1.1",
  "version": "Sans2.004"
}
```

- `id`: lowercase letters, digits and `_` (up to 64)
- `label`: a string, or locale → name
- `fonts`: the fonts to add, in order (the first is the default). Fonts in the zip but not listed are not added
- `license`, `version`: shown in the list only

### 3.2 Making a zip

The public repository `kazamap-hq/kazamap-fonts` has the script (`pack.sh`) and recipes that turn OTF/TTF fonts into this zip, using `build_pbf_glyphs`. The same recipe gives the same bytes. Check the license of the font before you share a zip; the Noto fonts are under the SIL Open Font License.

## 4. Placing fonts by hand

On a closed network, or when you manage the volume directly, you can place fonts without uploading. Use the same layout as the volume that kazamap writes:

```
<font_store>/
  Noto Sans CJK SC Regular/0-255.pbf ...
  Noto Sans CJK SC Bold/0-255.pbf ...
  .installed/noto_sans_cjk_sc.json
```

The manifest `.installed/<id>.json` tells kazamap which fonts belong to the font. `id` (the same as the file name), `label` and `fonts` are required; the others are optional:

```json
{
  "id": "noto_sans_cjk_sc",
  "label": { "en_US": "Noto Sans CJK SC" },
  "fonts": ["Noto Sans CJK SC Regular", "Noto Sans CJK SC Bold"],
  "license": "OFL-1.1",
  "version": "Sans2.004"
}
```

kazamap reads the manifests again when the `.installed` directory changes. A manifest with the wrong shape, a font without `0-255.pbf`, or a font that overlaps the built-in ones is not used (the api logs a warning once). Make the files readable by the webui container (nginx serves them as they are).

## 5. When text does not appear

- **The font is not in the list**: check the api log for `[FONTS]` warnings (§4)
- **"Fonts cannot be added"**: the `font_store` volume is not attached to the api, or it is not writable. The compose files attach it to the api (read and write) and the webui (read only)
- **Some characters are missing**: the zip has no pbf for that range. MapLibre shows nothing for the missing range
