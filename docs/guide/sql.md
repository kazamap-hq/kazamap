# SQL

> For: people who write SQL to look into data, show it on a map or make it a layer.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/sql.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/sql/`, `webui/src/views/main/table/query.tsx`, `webui/src/views/main/query/`, `webui/src/views/main/table/explorer.tsx`, `webui/src/views/main/map/preview.tsx`, `webui/src/locales/en_US/views/main/table.ts` (`query`), `webui/src/locales/en_US/views/main/index.ts` (`sql_panel`, `sql_underlay`), `api/src/service/queries.ts`, `api/src/manager/query_tx.ts`.
> What comes after making a layer is in [Layers](layers.md), and exporting the result to a file in [Printing and exporting data](print-export.md) §4.

---

## 1. The SQL screen

Click "SQL" on the left rail. The left has the place to write SQL and the result grid; the right has the map of the result.

![The SQL screen](shots/light/sql-view.webp)

From top to bottom, the left has:

| Where | What |
|---|---|
| Toolbar at the top | "Run", how rows are loaded, "Row limit", search_path, "Save as layer". The row count and the time at the right end |
| Above the editor | "Format", "Table list", "Notes" ("Reset" only while you edit a layer's SQL) |
| Editor | Where you write SQL |
| Result grid | The result of the run. The export button is below it |

Drag the border between the editor and the result grid to change their heights.

- There is only one SQL screen. Your SQL and its result stay when you move to other screens
- This browser remembers the SQL, the row limit, how rows are loaded, the search_path and the result, so you can carry on the next time you open it (a large result is run again when you open it)
- To keep SQL under a name, save it as a layer (§5)

The "Query" tab of a table screen is the same thing. Its first SQL is `SELECT * FROM …` for that table, and the SQL is kept for each table. ([Viewing and editing tables](tables.md))

## 2. Writing SQL

### 2.1 Completion

Suggestions for tables, columns and functions appear as you type. They are the tables and columns your current role can see, and PostGIS functions.

- "Format" (Shift + Alt + F) tidies the SQL
- Names without a schema are looked up in the order of the search_path (§2.3)

### 2.2 Table list

Click "Table list" above the editor to open a window of tables. Drag its title to move it, and its bottom right corner to resize it.

- The left lists schemas → tables → columns. Find one with "Filter by name"
- Double-click a name to add it to the end of the SQL, or drag it into the editor to drop it where you want
- Choose a table to see its contents in "Data", "Map" and "Info" on the right
- "Copy name" and "Open in the data view (new tab)" are next to its title

Only tables that kazamap has scanned are listed.

### 2.3 search_path

Click "search_path: default (…)" in the toolbar to change the order in which schemas are searched. Reorder with "Move up" and "Move down", and use "Remove", "Add a schema" and "Reset to default".

- A notice appears when the list has a schema where other people can create functions. Remove schemas you don't trust, or write functions with their schema
- A layer saved from this SQL builds its tiles with the same order

### 2.4 Notes

Click "Notes" to open a notes field to the right of the editor. It is plain text that is never run. This browser has one set of notes, shown in every SQL screen.

### 2.5 Putting a place from the map

Right-click the map on the right to get "Insert into query". It puts "ST_Point" or "lng,lat" of the place you clicked, or the area you draw with "Rectangle (select)", into the SQL. The icon on the right copies it instead. (Longitude and latitude, EPSG:4326)

When the cursor was last in the notes, it becomes "Insert into memo".

## 3. Running SQL and seeing the result

Click "Run", or press Ctrl (⌘) + Enter.

- Only a single statement can be run. You cannot run just a selected part
- BEGIN, COMMIT and the like, and COPY … FROM STDIN / TO STDOUT, cannot be run
- Parameters such as $1 are not supported. Write the values in the SQL
- A run that does not finish in 30 seconds is stopped (an administrator can change this)

### 3.1 How rows are loaded and the row limit

| Setting | Choices (defaults in bold) |
|---|---|
| How rows are loaded | **All at once** (gets up to the row limit in one go; sorting is done within those rows), 100 at a time (gets more as you scroll; the SQL is run again each time, and sorting is done on the server) |
| Row limit | 100 to 10,000 (**1,000** by default) |

When the row limit cuts the result, "Showing only the first {n} rows (row limit)" is shown; when the result is too large, "The result is large; showing only the first {n} rows". With 100 at a time and no ORDER BY, a notice says rows may shift between pages.

### 3.2 The result grid

The result grid is for looking only; you cannot edit it. Click a row to highlight it on the map on the right (Esc to clear).

### 3.3 When it does not work

The reason is shown above the editor. When PostgreSQL gives a position, "(line {line}, character {col})" is added and the place is marked in the editor.

| Message | What it means |
|---|---|
| The SQL failed. | A mistake in the SQL, for example. PostgreSQL's message follows |
| Permission denied. | Your current role cannot read the table, for example (sometimes you can switch with "Role" in the header) |
| Cancelled because it did not finish in time. | It took more than 30 seconds |
| Only a single statement can be run. | There are two or more statements |

## 4. Seeing the result on the map

A result with a geometry column is shown on the map on the right. The map draws every row, whatever the row limit.

- With two or more geometry columns, choose one with "Geometry column (query result)" at the bottom left of the map
- Rows with an unknown SRID are not drawn; their number is shown at the bottom left
- Click a feature to see the values of its row

### 4.1 Show underneath

Click "Show underneath: Choose…" at the top left of the map to choose one table, layer or map to show under the result. Choose from the "Data", "Layers" and "Maps" tabs, and click "Show underneath". The checkbox at the top left shows or hides it.

The map on the SQL screen does not show the layers of the map you have open. Show what you want to compare with here.

## 5. Saving as a layer

Saves the result as a map layer. It can be clicked only when the result has a geometry column.

1. Click "Save as layer" in the toolbar
2. Choose "New" or "Update an existing layer" and give it a name (with two or more geometry columns, choose one here too)
3. When a map is open, "Add to the map "{map}"" is shown (checked by default)
4. Click "Save"

The saved layer is a query layer that draws every row of the SQL result. The search_path at that time is saved with it.

Updating an existing layer changes every map that has the layer. The dialog shows how many maps use it.

How to change the layer's style and its SQL afterwards is in [Layers](layers.md) §3 and §4.3.

## 6. SQL that writes

SQL that writes, such as INSERT, UPDATE and CREATE, can be run only when an administrator allows it.

- In simple mode, an administrator has set "Who can write (sql_write_access)" in the system settings to "Administrators and allowed people"
- You are an administrator, or have been allowed "Query writes" in user management
- In strict mode, SQL that writes cannot be run (run it with your own DB role in a tool such as pgAdmin)

To run it:

1. Write the SQL and click "Run"
2. The "Run as a write" dialog says "{command} will run as a write and be committed. This cannot be undone."
3. Click "Run and commit"

- The result reads "{command}: {n} rows (committed)". With RETURNING, the written rows are shown in the grid
- After you create or drop a table, the table list is updated by itself
- The result of a write cannot be shown on the map, saved as a layer or exported
- Settings such as SET apply only within that one run. Choose the search_path in the toolbar
- A write inside a SELECT (a function call, nextval and so on) runs read-only and fails. Write it as an INSERT, UPDATE or similar statement

If you are not allowed to write and run SQL that writes, the reason is shown.

## 7. Other ways in

| From | What happens |
|---|---|
| ⋮ of a row in the data list → "Open in query" | Puts `SELECT * FROM …` for that table into the SQL screen and runs it. If you have SQL in progress, you are asked whether to replace it |
| The "Query" tab of a table screen | The SQL screen for that table (§1) |
| ⋮ of a layer → "Edit SQL" | A dialog to edit the SQL of a query layer ([Layers](layers.md) §4.3) |
| A draft made by AI | The SQL the AI wrote goes into the SQL screen, without running it. "This is a draft made by AI. …" is shown at the top: check it, then run it yourself ([The in-app AI](ai-chat.md) §6) |

To make a file of the result, click the export button below the result grid ("Export data…"). It exports every row, whatever the row limit. ([Printing and exporting data](print-export.md) §4)

## 8. When you cannot use it

- An administrator decides who can use SQL with "Who can use it (sql_access)" in the system settings (signed-in users by default). People who cannot use it do not see "SQL" on the rail, the "Query" tab of tables, "Open in query" or "Edit SQL" of layers
- In strict mode with no role chosen, "You have no current role, so this cannot be used." is shown and you cannot run SQL. Choose one with "Role" in the header
- In strict mode, if no connection is configured for your DB role, you cannot run SQL. Contact your administrator
