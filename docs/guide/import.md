# Importing data

> For: people who make tables from files, URLs or open data, and people who put data into tables that already exist.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/import.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/import/`, `webui/src/locales/en_US/views/main/import.ts`.
> The open data steps are left to [Getting started](getting-started.md#sec-2), scenarios and scheduled imports to [Import scenarios](import-scenarios.md), and date formats to [Date formats](date-formats.md). This guide only links to them.

---

## 1. What importing does

kazamap reads a file on your computer, data at a URL or open data, and makes it a table in the database.

- It makes a new table. It can also add rows to a table that already exists, or replace its contents (§4)
- Tables with no coordinates (only addresses or area codes) can be imported too. Locations can be made from columns (§5.2)
- The files in a zip can be imported together. Files of the same shape can go into one table (§3.2)
- How the data was read, the columns and how locations were made can be saved as a scenario and used again. Imports from a URL can also be scheduled (§8)

Imported tables are listed under Data. To open them as a table and a map, look at them and edit them, see [Viewing and editing tables](tables.md).

## 2. Opening the import screen

Click "Data" on the left rail, then "Import" at the top. The "Import data" screen opens.

![The start of the import screen](shots/light/import-entry.webp)

- **Dashed box at the top**: drop a file on it, or click it to choose a file (§3). Below the box are the formats that can be read and the size limit
- **Cards below the box**
  - "Open data": choose open data from a list and import it (§7)
  - "Import from a URL": the server fetches the data at a URL and imports it (§6)
  - "Saved scenarios": import with a scenario you saved before. Shown when there is at least one scenario (§8)

When there are no tables yet, the cards "Import a file" and "Start from open data" in the middle of the Data list open it too.

The arrow at the top left of the import screen goes back to the Data list.

**Formats that can be read**: CSV, TSV, Excel (xlsx), GeoJSON, Shapefile (zip), GeoPackage, KML / KMZ, GPX, FlatGeobuf, DXF, Parquet and more. Files without coordinates can be imported too. GeoTIFF, and PNG / JPEG with a world file (zip), are imported as images (rasters) (§11).

## 3. Importing a file

When you give it a file, the steps "Analyze → Choose Files → Destinations → Done" appear at the top of the screen.

### 3.1 Analyze

Inside your browser, kazamap first reads the file's format, number of rows, character encoding and coordinate system. Nothing has been sent to the server yet. When it is done, click "Next".

### 3.2 Choose Files (for a zip)

The files in the zip are listed. Check the ones to import and click "Next: destinations".

- Files whose names follow the same pattern (`shops_2025_01.csv`, `shops_2025_02.csv` …) are grouped into one row; "▸ Show files" lists them. Grouped files become one table
- One import can take only one format (you cannot choose CSV and Shapefile together)
- While you are on this step, the chosen files are being sent to the server in the background. "Uploading N%" is shown at the top right

When there is only one file, this step is skipped.

### 3.3 Destinations

Decide which file goes into which table, and how. The screen looks different depending on the number of files.

**When a zip makes two or more tables**

![Destinations for a zip](shots/light/import-dest.webp)

- "Files to import" are on the left and "Destination tables" on the right, joined by lines
- Click a box to open its details from the right (table settings for a destination box, how the file is read for a file box)
- Check several file boxes and "Bulk Settings" and "Exclude from Import" appear at the top. Use them to set the encoding or coordinate system for all of them at once
- At the bottom left are the counts of red "To decide" and yellow "To review" items. Step through them with "Previous issue" and "Next issue"
- Click "Import N tables (N rows)" at the bottom right to import

**When there is one file**

![Destinations for one file](shots/light/import-detail.webp)

The details fill the screen. "Source File | Destination Table" at the top switches between how the file is read and the table settings. The button at the bottom right imports.

**Tabs of the table settings**

| Tab | What you decide |
|---|---|
| Basics | Schema, table name and write mode (§4) |
| Columns | Columns to import, their names and types (§5.1) |
| Location | How locations are made, and the coordinate system (§5.2) |
| Reading | Excel sheet, header rows and rows to exclude (§5.3) |
| SQL | A transform before importing (§5.4) |
| Scheduled Import | Only when importing from a URL (§8) |

Below the details are "Output Table", "Output Map" and "Original Data", and changing a setting shows the result in them at once. When putting data into a table that already exists, "Existing Table" is shown too.

**Red and yellow notices**: red is something to decide because the result would not be what you expect as it is. Yellow is something kazamap guessed, for you to check. The import button can be clicked even with red items left. If the database does not accept the data, it fails at that point (§10).

## 4. Destination: which table the data goes into

By default kazamap makes a **new table** named after the file. Change the schema and table name in the "Basics" tab. If you have the permission, you can also "Create a new schema".

To put the data into **a table that already exists**, click "Choose" for the destination, pick the table in "Choose Destination Table", and choose how to write.

Write modes for a table that kazamap imported:

| Write mode | What happens |
|---|---|
| Replace contents | Makes a new table and swaps it in. Privileges, comments and the table's ID carry over, so maps and layers keep working. When other views use the table and the columns are the same, only the contents are replaced |
| Append | Adds rows. Columns are matched by name. It fails if the file has a column the table does not |
| Update by UID | Shown when the file has a `kz_uid` column. Rows with the same `kz_uid` are updated, others are added |

Write modes for a table kazamap did not import (made by another application):

| Write mode | What happens |
|---|---|
| Append | Only adds rows. If a row clashes with the primary key or a UNIQUE constraint, the whole import fails |
| Update by key | Matches rows by the primary key or a UNIQUE constraint: rows with the same key are updated, others are added |
| Update by key + delete | Updates by key, then deletes the rows whose keys are not in the file. Rows added by other applications are deleted too |

- A table with no primary key or UNIQUE constraint can only be appended to
- Only rows are written to such a table. Columns are not added and the table is not rebuilt. Its triggers, RLS and foreign keys stay in effect
- Views and materialized views cannot be written to. Use another name to make a new table

**Tables that keep history**: choosing "Keep history (append + latest _live)" as the table mode for a new table adds a version only for the rows that changed each time you import again, and shows only the latest versions as `name_live` (a materialized view). It needs a "key" to match rows (a facility ID, for example).

**When a table with the same name exists**

- When the name made from the file name clashes, kazamap makes a new table such as `name_1`. The destination box shows "(table name) already exists" and "import into (table name)". To put the data into the existing table, click the latter and choose a write mode
- When a name you typed is the same as an existing table, red "Choose how to write to the existing (table name)" is shown. Choose a write mode, or change the name

## 5. Columns, locations and reading

### 5.1 Columns

The "Columns" tab lists the file's columns, one per row.

- **Import**: unchecked columns are not imported
- **Column name**: can be changed. "Convert column names to snake_case" in the table settings makes them all lowercase with `_`. Turn on "Keep the original names" to keep the names from before the change as display names ([Display names and groups for tables and columns](table-display-names.md))
- **Type**: by default the inferred type, such as "Inferred (integer)". Choose from text, integer, numeric, date, timestamptz and more
- **Normalize values**: "Full-width → half-width", "Unify hyphens", and "Japanese number notation" (full-width, separators, △▲ minus)
- **Date format**: "Date format…" in a date column's menu reads dates written like `1.4.2026` or `Apr 1, 2026` ([Date formats](date-formats.md))
- When AI is available, "Translate column names to English (AI)" translates column names in other languages to English at once

When putting data into a table that already exists, columns are matched by the table's column names. "Compare the imported data with the destination table's columns" shows the columns that do not match.

### 5.2 Locations and coordinate systems

In the "Location" tab, choose where the shapes on the map come from.

- The file's geometry (GeoJSON, Shapefile and so on)
- X / Y (longitude / latitude) columns
- WKT, WKB or GeoJSON columns
- A column of grid square codes of your region (when the region pack has them)
- Join boundaries by code (kazamap attaches the boundaries it has, matched by area codes and the like)
- Coordinates from addresses (geocoding; only on servers where it is available)
- None (import the attributes only). Geometry can be added later

**Coordinate system**: when the file tells it (a Shapefile's `.prj` and so on), that one is used. When it does not, kazamap guesses candidates from the range of the values and fills one in ("(coordinate system name) (estimated)" is shown). You can import with the guess. If it is wrong, click a candidate and "Use this", or choose while looking at the map with "Other…".

- In "Check on map" opened by "Other…", search with "Search by name or number (e.g. zone 9, 6677)". Click a candidate to overlay it on the map, and "Confirm this coordinate system" sets it
- Some coordinate systems cannot be told apart by the numbers alone (the zones of a national grid, or the old and new datums). Look at how the data lines up on the map to choose
- Turn on "Transform to EPSG:4326 (WGS84 lon/lat) when importing" to import in latitude and longitude. It is turned on automatically when files in different coordinate systems go into one table

**Character encoding**: for CSV, TSV and Shapefile you can choose the encoding. Each candidate shows how sure the detection is ("Detected N%") and "Unreadable characters". Region packs can add candidates (Windows-1252 with the U.S. packs, for example). After importing, the text is UTF-8.

### 5.3 Reading

Decide the Excel sheet and range to read, the header rows ("First row is the header", "No header", "2-row header" and so on), and rows to exclude (total rows, note rows). Use it for tables with a title or notes above them, like statistical tables.

### 5.4 Transforming with SQL

In the "SQL" tab, transform the rows before importing with one SELECT statement (DuckDB SQL). Use it to combine columns, filter rows and so on. When AI is available, "Ask AI for suggestions" writes a draft.

## 6. Importing from a URL

Click "Import from a URL" at the start, enter the "URL" and click "Confirm".

- Besides published files, it reads Google Sheets, CKAN datasets, ArcGIS, WFS and OGC API - Features. "File type (auto-detected)" is guessed from the URL, so you usually do not need to choose it
- For CKAN, ArcGIS and the like, choose the "Target" to import (a resource, a layer, a feature type and so on) and click "Preview"
- After that, it is the same as Destinations for one file (§3.3)

The preview fetches only the beginning. The server fetches all the data when it imports.

On servers where the administrator has turned off importing from URLs (closed networks), "Importing from URLs is disabled on this server." is shown. Download the file and drop it instead.

## 7. Importing open data

Click "Open data" at the start to see the data listed by publisher. Choose the data, decide the area (a prefecture or state, for example), the schema and the table name, and click "Fetch and import". For the steps, see [Getting started](getting-started.md#sec-2). For the data you can choose, see [Public data list](data.md).

The version, license and source are shown below the data. For data whose conditions of use need checking, check "I have checked the conditions of use and will follow them" to import it.

## 8. Scenarios and scheduled imports

"Save as a scenario" on the screen after an import saves, under a name, how this import read the data, its columns, how locations were made and its transform. The file and the destination are not saved. Everyone can see and use saved scenarios.

- Choose one with "Saved scenarios" at the start to import another file or URL with the same settings
- When you give a file and a scenario's columns match it, "Import with this scenario" is shown on the Destinations screen
- When importing from a URL, set how often (for example "Daily at 3:00") in the "Scheduled Import" tab, and the schedule is registered when you import

For details, see [Import scenarios](import-scenarios.md). Registered schedules can be paused, resumed and run now from "Schedules" in My account ([My account](personal-settings.md#sec-4)).

## 9. After importing

**With one file**, the screen moves on to the progress of the import. It changes from "Waiting in the queue" to "Importing" (with stages such as "Reading" and "Writing", and the number of rows) to "Imported". While it is running, "Cancel" at the top right stops it.

When it is done, a summary of rows, columns and geometry is shown, with these buttons:

- "Open the table": opens the imported table as a table and a map (for a table that keeps history, "Open the latest (_live)" and "Open the history table")
- "Import another file": goes back to the start of the import screen
- "Save as a scenario" (§8)

Colored boxes tell you when the encoding was changed to UTF-8, when a guessed coordinate system was used, when some rows had empty geometry, and so on.

**With a zip**, the screen moves on to the "Done" step.

![Done for a zip](shots/light/import-done.webp)

Each table shows its result and "Open table". What was done is shown too, such as "Created (table name) as a new table", "Replaced the contents of (table name)" and "Files not imported: …". At the bottom left are "Save as a scenario" and "Import another file".

**The import continues even if you leave the screen.** If you leave while files are still being sent, the progress is shown at the bottom right of the screen. To look at it later, "Imports" in My account lists your imports ([My account](personal-settings.md#sec-3)).

**Importing again**: in the "Info" tab of the table, "Import" has "Re-import with the same settings" and "Choose a file and re-import", which update the table with the settings of the last import. Only the person who imported and administrators can see the import history.

## 10. When an import fails

**With one file**, a red box shows the reason, with "Details" (the message from the database and so on) under it. "Fix the settings" goes back to the Destinations screen to fix it.

**With a zip**, "Some tables could not be imported" is shown. The tables that succeeded stay. "Back to step 3 to fix" returns to Destinations with the failed tables selected. Fix them and import only the selected tables again.

When an import fails, these buttons are shown too:

- "Send to developers": sends the state of the import to the kazamap developers. You can see what will be sent before sending. Where the file came from (its URL) and the failure message are sent only when you check them. On servers where the administrator has not set up sending error reports, the button is "Report" and a report number is shown. If the problem continues, tell your administrator this number
- "Ask AI": shown when AI is available. Asks AI about the reason for the failure and how to fix it

## 11. Importing images (rasters)

GeoTIFF, and PNG / JPEG with a world file (zip), are imported as images laid over the map, not as tables. The steps are not shown; instead a screen opens where you decide "File", "Coordinate system", "Map image" and "Make it data" in that order.

Imported images can be seen by everyone who uses kazamap. For how image tiles are served, see [Image tiles](raster-tiles.md).

## 12. When it says you cannot import

A red box may appear at the start, and you cannot give it a file.

| Message | Reason and what to do |
|---|---|
| You have no current role, so you cannot import. | No role is chosen in the header. Choose a role |
| You have no roles you can use. | You cannot import until an administrator grants you a role |
| There is nowhere to import into. | The current role has no permission to create or write to tables. Ask your server administrator |

The schemas you can import into depend on the privileges of the role chosen in the header. On servers in strict mode, you import connected as your own database role ([Managing users](users.md#sec-8)).
