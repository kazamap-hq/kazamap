# Display names and groups for tables and columns

> For: anyone who wants the data list in kazamap to show readable names instead of `schema.table`, and to sort tables into groups — the person who owns the tables (setting them from the database with `COMMENT ON`) or a kazamap user who can edit a table's settings.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/table-display-names.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. What you get

- The data list (the left pane) can show tables by **display name** instead of the real name, with the real name (`schema.table`) on a second line
- Tables can be listed **by group** instead of by schema. A group is just a label; it does not move or change the table
- Columns can have display names too. They appear in the table grid header (with the column name underneath), in the column list on the Info tab, in map popups, in the reference label picker and in the temporary layers on the working map. In map popups, hover over a column name to see the real name
- Clicking a column name in the grid header copies the real name (the column name), so you can paste it into SQL even while display names are shown. To sort, click the mark at the right end of the header
- Two switches at the top of the data list choose "Schema / Group" and "Display name / Real name". Your browser remembers them

Display names and groups are **only shown on screen**. Queries, SQL and links keep using the real names, so renaming here never breaks anything.

## 2. Where a name comes from

There are two sources. **What you set in kazamap wins over the comment in the database.**

| | Set in kazamap (Info tab) | Comment in the database | Otherwise |
|---|---|---|---|
| Table display name | "Display name" | `kz[…]` in the table comment (§3) | the table name |
| Table group | "Group" | `kz[…]` in the table comment, then `kz[…]` in the **schema** comment | no group |
| Column display name | the pencil in the Info tab's column list, or "Change display name" when you right-click a column header in the table grid | `kz[…]` in the column comment | the name from the import scenario, if the table was imported with one; otherwise none |

Clearing a value in kazamap falls back to the comment again.

Imports also set the kazamap values. When you rename columns while importing (for example translating column names into English with the AI), the original column names become the column display names, and the file name becomes the table display name when it differs from the table name (for a workbook with two or more sheets, the import screen uses "file name sheet name"). Turn off "Keep the original names" on the import screen (or set `label` to `null` in the import plan) to keep none. An import never overwrites a display name that is already set. When you import into an existing table, file columns whose names match a column's display name are matched to that column.

## 3. The comment format `kz[…]`

kazamap never writes comments to your database. You write them yourself with `COMMENT ON`; kazamap only reads them.

```sql
-- table: group and display name
COMMENT ON TABLE public.city_points IS 'kz[Administrative,City centers] One point per city hall.';
-- table: display name only
COMMENT ON TABLE public.road_lines IS 'kz[Road centerlines]';
-- table: group only (note the trailing comma)
COMMENT ON TABLE public.bus_stops IS 'kz[Transport,]';
-- schema: the default group for every table in it
COMMENT ON SCHEMA survey IS 'kz[Field survey]';
-- column: display name only
COMMENT ON COLUMN public.city_points.code IS 'kz[Municipality code] 5 digits, JIS X 0402';
```

Rules:

- `kz[…]` can be **anywhere** in the comment — at the start, at the end or in the middle. Only the **first** `kz[…]` is used
- Only lowercase `kz[` is recognized (`KZ[` is ordinary text)
- Tables: the part before the **first comma** is the group, the rest is the display name (spaces around them are trimmed). So a group cannot contain a comma, but a name can: `kz[Statistics,Population, 2020]` is group "Statistics", name "Population, 2020". Brackets inside are kept when they come in pairs: `kz[Roads,Route [national]]` is group "Roads", name "Route [national]"
- An empty part means "not set". `kz[]` sets nothing
- Schemas: the whole content is the group. If there is a comma, only the part before it is used
- Columns: the whole content is the display name (commas are fine). Columns have no group
- The rest of the comment (without `kz[…]`) is the **description**. It is shown as a tooltip in the data list and on the Info tab. A comment without `kz[…]` is only a description; it is never used as a name
- The text is shown as plain text, never as HTML

## 4. When changes show up

- **Comments**: kazamap reads them when it scans the database. Press "Scan" at the top of the data list. Changing a table, column or schema comment creates a new version of the table's information, the same as a change to its columns. Changing a schema comment updates every table in that schema
- **Values set in kazamap**: right away, for everyone. They are kept in kazamap's own tables, not in your database, and appear in the table's update history
- A column display name set in kazamap is tied to the column name. If you rename the column, the display name is dropped

## 5. Who can change them

- Comments: whoever can run `COMMENT ON` in the database (the owner of the table or schema)
- Values in kazamap: users who can edit the table's settings (the same permission as tags and key columns). Others see the values but cannot change them (the fields are disabled, and the column pencil and the header menu item are hidden)
- The AI tools (MCP) can read and change the same values: `list_tables`, `describe_table` and `update_table_meta` (see the MCP guide)

## 6. Limits

- Display name and column display name: 128 characters. Group: 64 characters. These limits apply to values set in kazamap; names from comments are not cut
- One group per table. Groups cannot be nested
- There is no way to say "no group" in kazamap when the comment or schema gives one; change the comment instead
- Display names are used in the data list, the column headers, the Info tab, map popups, the reference label picker and the temporary layers on the working map. Other places (layer names, import destinations, query results) still show real names
