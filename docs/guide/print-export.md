# Printing and exporting data

> For: people who print a map, make it a PDF or an image, and people who export tables or the result of SQL to files.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/print-export.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/map/print/`, `webui/src/views/main/data/export/`, `webui/src/locales/en_US/views/main/map_print.ts`, `webui/src/locales/en_US/views/main/data_export.ts`.
> Printing and images in Safari and Edge on Windows, and opening the exported files in Excel and QGIS, have not been checked yet.
> Exporting how a map looks is in [Layers](layers.md) §7.

---

## 1. Printing a map, or making a PDF

Press the print button (Print / PDF / Image) at the top of the map, left of the ⋮. It is only on the map screen. It works on a map you have not saved, and uses what you see now (including changes not saved).

A dialog fills the screen. The left shows how it will come out, the right has the settings. Switch between Print / PDF and Image at the top.

![The print dialog of a map](shots/light/map-print.webp)

| Setting | Choices (defaults in bold) |
|---|---|
| Paper | **A4**, A3, B5 (JIS), B4 (JIS), A2, A1, A0. **Landscape**, Portrait |
| Layout | **Legend on the right**, Legend at the bottom, Map only |
| Legend | Choose the layers in the legend from the visible layers |
| Basemap | The basemap to print with |
| Resolution | 150, **200**, 300 dpi |
| Text | Title (the map's name by default), Subtitle, Note, Date (today by default) |
| Map elements | Scale bar, Scale ratio, North arrow (all on by default) |
| Set scale | Not set (the current scale), or 1:1,000 to 1:1,000,000 |

- You can move the map in the preview to set the extent. There are also Back to the original view and Fit to features
- Fit and Actual size at the bottom right of the preview switch the zoom of the preview
- When the map is tilted, the scale bar and scale ratio do not show. Press View from above to get them back

Press Print. The map is drawn, then the browser's print dialog opens.

**To make a PDF**: in the browser's print dialog, choose "Save as PDF" as the destination.

- If a large paper and a high resolution cannot be drawn, the resolution is lowered and you are told
- Text and lines are drawn at the same size as on the screen. Raster basemaps such as photos do not get more detail at a higher resolution
- This browser remembers the settings for each map (except the date)

## 2. Saving the map as an image

Switch to Image at the top of the dialog. A frame shows on the map; move the map to fit the frame. What you see in the frame is enlarged to the size you set and saved.

| Setting | Choices (defaults in bold) |
|---|---|
| Aspect ratio | **Same as paper**, 16:9, 4:3, 3:2, 1:1, Free |
| Width, Height | In pixels (**1920×1080** by default, up to 16384) |
| Margin | The width and color of the margin. For PNG, Transparent margin is also possible |
| Format | **PNG**, JPEG (choose the quality for JPEG) |
| File name | The title if empty, and "map" if the title is empty too |

Press Save image to download it.

- The title, legend and scale are not put in the image
- If it is too large for this device to draw, you are asked to make it smaller

## 3. Attribution

When you give a printed map or an image to other people, include the attribution of the basemap and the data.

- **Print**: Basemap attribution and Data attribution are included. You can change the text. You can uncheck them to leave the attribution out, and a notice shows when you do
- **Image**: Add attribution to the image is on by default. Choose where it goes (Map, bottom right / bottom left / top right / top left, or Margin below the map) and its background color and opacity. If it does not fit, part of it is left out and you are told. When you turn it off, the attribution text is shown for you to copy

## 4. Exporting data

Writes a table, the result of SQL or a layer's rows to a file. Only people the administrator allows can export (by default, everyone who is signed in). People who cannot export do not see where to start it.

### 4.1 Where to start it

| From | Button | What is exported |
|---|---|---|
| The table screen | The export button above the grid (Export data…) | The table. You can also choose the current filters, sort and visible columns |
| The result of SQL | The export button below the result | All the rows of the result (whatever the screen's limit or LIMIT; not for the results of SQL that writes) |
| The layer list | ⋮ of a row → Export → Export data… | The layer's rows. Owner and administrators only |

Data cannot be exported from a map (Export style in a map's ⋮ exports how it looks).

### 4.2 What you choose

![The Export data dialog](shots/light/data-export.webp)

**Format**:

- Table: CSV, TSV, Excel (xlsx), OpenDocument spreadsheet (ods), Parquet, JSON
- Geographic: GeoJSON, GeoJSONSeq, Shapefile (zip), GeoPackage, FlatGeobuf, GeoParquet, KML, GML, GPX, DXF, MapInfo TAB (zip), ESRI FileGDB (zip), SpatiaLite, PostgreSQL SQL

CSV is the default, and this browser remembers the format you chose last. Without a geometry column, the geographic formats cannot be chosen.

| Setting | Choices (defaults in bold) |
|---|---|
| Rows (when opened from a table) | **Current view (filters, sort, visible columns)**, All rows and columns |
| Area | **No limit**, Current map extent, Regions |
| Geometry column | Chosen when there are two or more geometry columns |
| Coordinates (table formats) | **Leave out**, Latitude and longitude columns (points only), WKT, WKB (hex), GeoJSON |
| Coordinate system | **Keep the source**, Longitude/latitude (EPSG:4326), EPSG code |
| Encoding (CSV, TSV, Shapefile, MapInfo) | **UTF-8**, Shift_JIS (CP932) |
| Headers | Display names, Column names (by default, display names for table formats and column names for geographic formats) |

- **Area, Current map extent**: limits to the map's extent when you chose it. If you move the map, press Use the current extent again
- **Area, Regions**: shown when there is region data. Search regions by name and choose several. Only regions with data, with row counts keeps only the regions that have rows and counts them
- GeoJSON, KML, GPX and some others are always written in longitude/latitude
- DXF has only the shapes and the layer names (no other columns)
- For ESRI FileGDB, when points, lines and polygons are mixed, choose one .gdb with a feature class per type, or one .gdb per type. Shapefile is always split into files by type

When the source table has attribution, "Exported files do not carry the attribution" is shown with the attribution text. Include it wherever the data is used.

### 4.3 Exporting and getting the file

Press Export to start exporting on the server. It goes on even if you close the dialog. There is no limit on the number of rows or the time.

- When it is done, the dialog's button becomes Download
- You can also get it from the export button in the header (Exports). The button shows only while something is queued, running or ready to download. Its list has Download and Cancel
- If it finishes while you have the screen open, "The export of "(name)" is ready" shows at the bottom right
- Exports in [My account](personal-settings.md) lists the exports you started, newest first, up to 50

The file can no longer be downloaded after a set time (24 hours by default). Only the person who started the export can download it (administrators cannot download other people's either).

### 4.4 What the export changed

When the contents had to be changed to fit the format, a notice shows after it is done. The export does not stop.

- Split into several sheets because of the row limit (Excel and similar)
- Columns with numbers of more than 15 digits made into text cells
- Values over the cell limit (32,767 characters) emptied or cut
- Characters that Shift_JIS cannot hold made "?"
- Column names changed
- Points, lines and polygons split
- Coordinate systems that differ made the same as the most common one
- Rows with shapes or values the format cannot hold left out or emptied
- Geometry columns left out
