# Viewing and editing tables

> For: people who look at database tables as a table and a map, and people who edit rows and shapes.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/tables.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/table/`, `webui/src/views/main/geom_edit/`, `webui/src/locales/en_US/views/main/table.ts`.
> How to give display names and groups is left to [Display names and groups for tables and columns](table-display-names.md). This guide only links to it.
> The wording follows the "Edit" page of the website.

---

## 1. Opening a table

Click "Data" on the left rail and the left pane lists the tables. Click a row to open that table (the parts of the list are in [Screen tour](screen-tour.md#sec-2-1)).

The "⋮" at the right end of a row in the list (or right-clicking the row) also offers:

- "Open" and "Open in query" (only for people who can use SQL)
- "Add to map ▸": adds this table to a new map or the current map (only when it has a geometry column)
- "Change display name" and "Change group" ([Display names and groups for tables and columns](table-display-names.md))
- "Update structure": reads only this table again after you changed its columns or privileges on the database side

Tables that show a lock icon ("Read-only") or "No primary key" at the right of their row can be looked at but not edited (§3.1).

## 2. The table screen

![The table screen](shots/light/table-view.webp)

When you open a table, the table screen fills the screen.

- **Header**: at the left end, the arrow "Back to list", `schema.table`, and the kind (table, view and so on). On the right, the estimated number of rows, the role in use ("Effective role"), and the switch for how the map and table are laid out ("Side by side", "Stacked")
- **Map**: shows the table's shapes. Drag the border between the map and the table to move it
- **Tabs at the bottom**
  - "Data": the table (§2.1)
  - "Query": runs SQL on this table. Shown only to people who can use SQL
  - "History": the version history of rows (§5). Shown only for tables that keep history
  - "Info": the table's settings and state (§7)

When there are unsaved changes, the tab name becomes "Data •". Values and SQL you were typing stay when you switch tabs.

### 2.1 Looking at the table

Along the top of the table (from the left):

- **Reload icon**: gets the latest state. If the columns or privileges have changed on the database side, "The table structure has changed" is shown and you are asked whether to update the structure
- **"Add filter"**: narrows the rows by choosing a column, a condition (=, ≠, <, contains, is NULL and so on) and a value. Added conditions are shown as chips along the top; × removes one. "Clear all" removes them all
- At the right end, the number of rows ("About N rows" when they cannot all be counted) and an icon to change which columns are shown and their order

The row under the column headers filters too. Text matches part of the value, numbers take a range or empty (NULL), and dates take a range.

- **Sorting**: click the sort button at the right end of a column header. One column at a time
- **Copying a column name**: click the name in a header to copy the database column name (handy when writing SQL)
- **Column width and pinning**: right-click a header to pin the column left or right, change its width, or fit the width automatically
- **Export**: "Export data…" exports with the current filters, order and visible columns (only for people allowed to export)

### 2.2 How the map and table work together

- Click a row in the table to select it. The selected row lights up orange on the map, and the row under the mouse lights up green. Click it again or press Esc to deselect
- "Show on map", shown when you hover over a geometry cell, moves the map to that shape
- Click a shape on the map to see that row's values. When shapes overlap, choose from the list. "Show rows" at the bottom jumps to that row in the table
- "Show all / Filtered" at the top left of the map shows only the rows filtered in the table
- "Save as layer" above the map saves the current look as a layer. "Overlay existing data" on the right of the map lays other tables and layers over it

## 3. Editing rows

### 3.1 Tables you can edit

A table can be edited when all of these are true:

- Its kind is a table (partitioned tables included)
- It has a primary key or a NOT NULL UNIQUE index (used to tell rows apart)
- The current role has the UPDATE, INSERT and DELETE privileges on its columns

Views, materialized views, foreign tables and tables with no primary key can only be looked at. On tables you cannot edit, a lock icon is shown along the top of the table and the editing buttons are not.

### 3.2 Changing values, adding rows and deleting rows

- **Changing a value**: double-click a cell. Enter applies, Esc cancels. "Set NULL" empties it (NULL). Long text and JSON are edited in a separate dialog
- **Adding a row**: click "Add row" and a new row appears at the top of the table. Columns with no value yet are shown in italics as "DEFAULT" (columns with a default value) or "NULL"
- **Deleting a row**: "Delete this row (applied when you save)" at the right end of the row or in its right-click menu. Ctrl (⌘ on a Mac) + Delete deletes too. "Undo delete" brings it back

Changed cells are colored. A value that does not fit the type shows "Not a valid value for this type".

### 3.3 Saving

When there are changes, "N unsaved", "Discard" and "Save" appear above the table.

Click "Save" to write all the changes to the database in one transaction. Either everything is written or nothing is. When it is done, "Saved (N added, N updated, N deleted)" is shown and the map is redrawn.

If you try to close the table without saving, you are asked whether to discard the changes.

### 3.4 When someone else edits at the same time

When saving, kazamap checks for each row that the value before your change is still the value in the database. If someone else (or another application) changed the same row after you loaded it, nothing is saved and "N rows were changed or deleted elsewhere after loading. Nothing was saved." is shown.

- Conflicting cells get a red outline; hover over one to see the current value
- "Overwrite current values": keeps your changes on top of the values changed elsewhere. Click "Save" again to write them (changes to rows deleted elsewhere are dropped)
- "Drop conflicting changes": drops only the conflicting changes

When a change cannot be written because it breaks a constraint or lacks a privilege, kazamap shows which change failed and on which constraint or column.

## 4. Editing shapes

### 4.1 Opening the shape editor

Double-click a geometry cell in the table, or click "Edit shape" shown when you hover over the cell. To draw the shape of a new row, "Add row" first and then draw. It cannot be opened from a shape on the map.

![Editing a shape](shots/light/geom-edit.webp)

The shape editor opens over the table screen. At the top are `schema.table · column · key`, the number of vertices, "Cancel" and "Apply".

When it cannot be opened, the reason is shown (shapes with Z or M, columns with an unknown coordinate system, curves, shapes with more than 10,000 vertices, no privilege and so on).

### 4.2 Drawing, editing and deleting

The tools along the top:

- "Select and edit" (V): click a shape to select it, and drag its vertices or edges to change it. Dragging the middle of an edge adds a vertex. Right-click a vertex to delete it
- "Draw points" (P), "Draw a line" (L), "Draw a polygon" (G), "Draw a rectangle" (R)
- "Undo" and "Redo" (⌘Z / ⇧⌘Z), "Delete the selection" (Delete)
- Combining and subtracting polygons, joining lines, cutting (K), and cutting with lines
- "Snap to shapes" (S): snaps to nearby vertices and edges

Tools that do not fit the column's type are not shown. In multi columns (MultiPolygon and so on) and columns with no fixed type, you can draw more shapes on a row that already has one. In point columns, you can draw only when the shape is empty.

When you delete the whole shape, choose from "Empty the shape", "Delete the row" and "Cancel (restore the shape)".

"Surrounding data" at the top right of the map shows other columns of the same table, or other tables and layers, so you can snap to them.

### 4.3 Applying and saving

"Apply" puts the shape change into the table's unsaved changes and goes back to the table screen. **It is written to the database when you click "Save" in the Data tab** (§3.3).
Invalid shapes, such as self-intersections, are reported when you save.

## 5. Row history and reverting

History is kept only for **tables that keep history** (made with "Keep history" when importing or creating a new table). Each change to a row adds a version, and the latest versions are shown as `name_live`. Ordinary tables have no row history.

"History" in the "Info" tab is a record of changes to the table's structure and settings, separate from row history.

### 5.1 Looking at the history

- Select a row in the table and click "Row history" at the top. "Row history" shown when you click a shape on the map opens it too
- Open the "History" tab and "Changes" appears on the left. Filter by period (7 days by default, up to 31 days), "Written by" and "Deleted rows only". The kinds are "Added", "Changed", "Deleted", "Restored" and "Reverted"
- "Row versions" on the right lists that row's versions, newest first, with the columns that changed from the previous version shown as before → after. "Show on map" for each version overlays its shape on the map (the previous shape in gray)

### 5.2 Going back to an earlier version

Click "Revert to this version" on the version you want. The confirmation shows "Now" and "After reverting" for each column.

- Reverting **adds a new version** with the values of that version. Earlier versions are not deleted, and the revert is kept in the history too
- A deleted row comes back when you revert to a version from before it was deleted
- The whole row is reverted. Single columns cannot be reverted
- Only people who can edit rows can revert

## 6. Making a new table

Click "New table" in the left pane and "Create a New Table" opens.

![Create a New Table](shots/light/create-table.webp)

- "Schema" and "Table name". Turn on "Add display names" to also give a display name and a group
- "Columns": enter a "Column name" and "Type" for each column (and a "Display name" when "Add display names" is on). It starts with `id` (integer) and `name` (text). "Add Column" adds more, and "Move up", "Move down" and "Remove" reorder them. kazamap adds the row ID (`kz_uid`)
- "Geometry": "Geometry type" (None, Point, Line, Polygon, Mixed), "Multi", "Coordinate system (SRID)" (4326 for latitude/longitude) and "Geometry column"
- "Keep history": makes a table that keeps earlier versions when rows are changed (§5)
- "Database structure" on the right lets you decide while looking at other tables' column names. Double-click a column to add a column with the same name

Click "Create" to make the table and open its table screen. Then add rows with "Add row" and draw shapes from the geometry cells. Change detailed types and constraints after creating it, in the Query tab or in pgAdmin and the like.

**Making a table with the same columns as another**: "Copy Structure" under "Columns" in the Info tab makes a new table with that table's columns and geometry. Rows, constraints, defaults, indexes and privileges are not copied.

When there are no tables yet, the card "Create an empty table" in the middle of the list opens it too.

## 7. The Info tab

These sections are shown, from the top:

- **Display settings**: "Display name", "Group", "Hide in the list" and "Tags". For views you can also set "Key columns" (the columns that tell rows apart), which makes loading the table stable and faster. People with the table's "Roles that can write" and administrators can change them ([Display names and groups for tables and columns](table-display-names.md))
- **Overview**: description, kind, estimated rows, primary key, effective role and more. When a NOT NULL UNIQUE index is used instead of a primary key, it is shown here
- **Privileges**: "Roles that can read", "Roles that can write" and the privileges of the current role. After GRANT or REVOKE in the database, read the table again
- **Columns**: the list of columns and their display names, and "Copy Structure" (§6)
- **Geometry columns**: the list of geometry columns. For kazamap's tables you can "Add geometry" and "Set SRID"
- **Source and license**: the source of tables imported from open data
- **Import**: the history of imports into this table, importing again, and scheduled imports ([Importing data](import.md#sec-9))
- **History**: a record of changes to the table's structure and settings

## 8. When what you see changes

- **It depends on the privileges of the database role.** Columns you cannot read are not shown in the table. For columns and operations without UPDATE, INSERT or DELETE privileges, the buttons are not shown or the cells cannot be edited. With a role that has only SELECT, only the lock icon is shown
- **People with two or more roles** can switch roles in the header. Switching changes which columns are shown and what can be edited ([Screen tour](screen-tour.md#sec-4))
- On servers in **strict mode**, tables cannot be opened until you choose a role. Choose a role in the header ([Managing users](users.md#sec-8))
- Hidden tables are not shown in the list. Administrators can show them with "Show hidden tables" under "Display" in the list
