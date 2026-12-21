# Import scenarios

> For: anyone who imports the same kind of file again and again, and anyone (or any AI client) who edits a saved scenario's JSON or turns it into a pack.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/import-scenarios.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. What a scenario is

A scenario is the way a file was read, kept under a name: the format, the character encoding, the header rows, the columns (names, types, value readings, date formats), how the location is made (coordinates, codes, addresses), the transform SQL and so on. It does not keep the file or the destination (schema and table).

A scenario is for one table, or for a whole zip. A **whole-zip scenario** keeps how the files in a zip were grouped into tables (the grouping rules, §4) together with how each of those tables was read. The next zip of the same shape is then grouped the same way, and each table is read as before.

The open data offered by region packs are scenarios too. A scenario you save has the same shape as a pack's, so it can be exported and put in a pack as it is (§5).

A scheduled import (re-importing from a URL on a schedule) always uses a scenario (a whole-zip scenario for a schedule of a whole zip, §6): it fetches the URL again and reads it with the scenario's current contents, so a change to the scenario applies from the next run (whoever made the change). When you overwrite a scenario that other people's scheduled imports use, the screen lists them first (owner and destination table) so you can let them know; cancel and nothing is saved.

To import a new file with a saved scenario, drop the file. If a scenario can be used for it, **Import with this scenario** appears in the destination step (for a zip, the file's row in the file step also shows "Scenario: name").

- A saved scenario is offered when the format is the same and every column the scenario names is in the file. Scenarios that name no columns, and scenarios with transform SQL, are not offered
- Pressing the button fills the settings as the scenario says. You can still change them; then the import is not marked as using the scenario
- A scenario is never used automatically

For a zip, a whole-zip scenario that fits at least one of its tables is offered above the list of files in the destination step. **Import with the whole-zip scenario** asks first (table names, destinations and settings you changed in the destination step are reset), then groups the files again with the scenario's grouping rules and sets up each table. The note that appears then shows how many tables it fitted; **Cancel** next to it puts the grouping and every table back as they were. A table's own **Cancel** takes the scenario off that table only.

Each table of the zip gets a way of reading from the whole-zip scenario in this order:

1. The table that the same grouping rule made when the scenario was saved, if the format is the same (so `shops_2025` is read like `shops_2024` was)
2. Otherwise, a table no rule made, saved with the same format, whose columns (as they were when it was saved) are all in the files. When several fit, the first in the scenario wins (tables with more columns come first)
3. Otherwise none: the table keeps the automatic settings, as without a scenario

A file that is not a zip is matched by its columns only.

To choose a scenario yourself, use one of the entries on the import screen: **Open data** (a pack's scenarios) or **Saved scenarios** (shown once a scenario has been saved). Choose the scenario, then how to get the data:

- **Fetch automatically** (open data only): the server fetches the data from the distributor. Choose the area and the destination below it and press the import button. Data whose license asks you to confirm its conditions shows a checkbox there
- **From a URL** (saved scenarios): look up the URL and preview it as usual. **Import from a URL** on the import screen does the same without a scenario
- **From a file**: drop the file. For open data, follow the distributor's instructions to download it

With a scenario chosen, the scenario is used in the destination step as soon as the file is read (a whole-zip scenario's grouping rules are used for the zip, and each table is set up as above). If it does not fit the file (another format, or columns missing), you are told so and the settings are left as they were.

## 2. Saving a scenario

- **Save as a scenario** is at the bottom left of the screen shown after an import finishes, and in the **Import** section of a table's **Info** tab (from the last import into that table; that table only)
- When the import made two or more tables, choose **What to save**: **Everything** (the default) saves a whole-zip scenario, or choose one table to save how that table was read. A one-table scenario does not keep grouping rules

![The Save as a scenario dialog with Everything chosen](shots/light/scenario-save-whole.webp)

- A whole-zip scenario cannot be saved while a table has failed (use **Fix in step 3** and import again), or when the column names of a table could not be read (it could not be matched in the next import). Hover over the button to see why
- When two tables were made by the same grouping rule with different settings, the first one is kept for both, and the dialog says so
- Only imports into a table from a file or a URL can be saved. Open data fetched by a pack, rasters, new empty tables and tables split from another table cannot
- Give it a name (and a description if you like). Everything is fixed as it was in that import
- To update a scenario you made, choose **Overwrite a saved scenario** and pick it. The name and description stay; the contents are replaced. If the import used a saved scenario that you can edit (even if you changed its settings), the dialog opens with **Overwrite a saved scenario** and that scenario already chosen (a whole-zip scenario only when saving everything). A one-table scenario that a scheduled import uses cannot be overwritten with everything
- Everyone can see and use saved scenarios. Only the person who made one and administrators can change or delete it
- Turning on **Scheduled import** in the **Scheduled Import** tab of a URL import (or **Create a schedule** in a table's **Info** tab) also saves the import settings as a scenario, named after the destination table unless you give it a name. For a zip, **One for the whole zip** saves a whole-zip scenario, named after the zip unless you give it a name (§6)

## 3. The list of saved scenarios

**List** in **Saved scenarios** on the import screen shows every saved scenario, newest first, with who made it. A whole-zip scenario shows how many tables and grouping rules it has ("Whole-zip scenario: 3 tables, 1 grouping rules"; "matched by column names" when it has no rules). From the list you can:

- **Export** it as a pack definition (JSON, §5)
- **Rename** or **Delete** it (the person who made it and administrators only). Deleting does not touch tables already imported, but it stops the scheduled imports that use the scenario (anyone's; you are told how many first). A stopped scheduled import can be resumed by choosing another scenario through the API (`PUT /api/imports/schedules/:uid` with `scenario`)

## 4. The JSON

The screen does not edit a scenario's contents; save it again from another import (§2), or edit the JSON through the API. This is the shape an AI client works with.

The API (logged in, or with an API key):

| Request | What it does |
|---|---|
| `GET /api/scenarios/user` | the list (everyone's) |
| `GET /api/scenarios/user/:uid` | one scenario |
| `POST /api/scenarios/user` | save `{ "title", "hint"?, "plan" }` (one table) or `{ "title", "hint"?, "tables", "series_rules"? }` (a whole zip) |
| `PUT /api/scenarios/user/:uid` | change any of `title`, `hint`, `plan`, `tables`, `series_rules` (the person who made it and administrators only). `plan` makes it a one-table scenario (its rules are removed; `plan` cannot be sent with `series_rules` other than `null`), `tables` makes it a whole-zip scenario (with the `series_rules` sent, or its current ones). `series_rules` alone changes a whole-zip scenario's rules (`null` removes them) |
| `DELETE /api/scenarios/user/:uid` | delete it (the same) |
| `GET /api/scenarios/user/:uid/schedules` | other people's active scheduled imports that use it: `[{ owner_name, target_schema, target_table }]` (the same; your own are left out) |

`plan` is an ImportPlan of the kind `table` without `version`, `kind`, `source`, `target`, `scenario` and `estimated`, plus two fields of its own:

| Field | Meaning |
|---|---|
| `format` | the file format (`csv`, `xlsx`, `shapefile`, `geojson`, … or a pack's reader) |
| `encoding`, `sheet`, `range`, `header_rows`, `exclude_rows` | how the file is read |
| `columns` | `{ source, name, type, include, normalize, timezone, date_format, label }` for each column. Leave it out to take every column as it is (`column_case: "lower"` lowercases the names) |
| `geometry` | how the location is made: `native`, `xy`, `wkt`, `wkb`, `geojson`, `grid`, `code_join`, `geocode` or `none` (the same as in an ImportPlan) |
| `lookups`, `transform`, `dissolve`, `split`, `source_column` | the same as in an ImportPlan |
| `table_mode`, `key_columns` | `append` keeps the history of rows, matched by `key_columns` |
| `defaultTable` | the table name offered when the scenario is used |
| `fileImportable` | `true` (a saved scenario is always used with a file or a URL) |

When it is saved, the plan is checked the same way as an import (with a placeholder file and destination), and defaults are filled in. `join` (joining a position file, which needs files fetched by a pack) cannot be used. Unknown fields are rejected.

```json
{
  "title": "Shop list",
  "plan": {
    "format": "csv",
    "encoding": "shift_jis",
    "header_rows": 1,
    "columns": [
      { "source": "Name", "name": "name", "type": "text" },
      { "source": "Opened", "name": "opened", "type": "date", "date_format": { "patterns": ["yyyy/M/d"] } }
    ],
    "geometry": { "type": "xy", "x": "Lon", "y": "Lat", "srid": 4326, "column": "geom" },
    "defaultTable": "shops",
    "fileImportable": true
  }
}
```

A scenario's transform SQL runs as the person who uses the scenario, with the same checks as any import. Date formats are described in [Date and time formats in imports](date-formats.md).

### A whole zip

A whole-zip scenario has `tables` instead of `plan`: one item per table, in the order they are tried (§1), up to 200.

| Field | Meaning |
|---|---|
| `rule` | the number (from 0) of the item of `series_rules.groups` that made the table, or `null`. One table per number |
| `match` | for a table no rule made: `{ "format", "columns" }`, the format (the same as the plan's) and the columns the files must all have. Exactly one of `rule` and `match` |
| `plan` | how the table is read, as above. It must be usable with a file (`join` and position references cannot be used) |

```json
{
  "title": "Shops by year",
  "tables": [
    { "rule": 0, "match": null, "plan": { "format": "csv", "geometry": { "type": "xy", "x": "lon", "y": "lat", "srid": 4326, "column": "geom" }, "defaultTable": "shops", "fileImportable": true } },
    { "rule": null, "match": { "format": "csv", "columns": ["id", "name"] }, "plan": { "format": "csv", "geometry": { "type": "none" }, "defaultTable": "other", "fileImportable": true } }
  ],
  "series_rules": { "version": 1, "groups": [{ "match_re": "shops_(\\d{4})_\\d{2}\\.csv", "series": "shops_{1}" }] }
}
```

### Grouping rules

`series_rules` (optional, whole-zip scenarios only) decides how the files in a zip are chosen and grouped into tables. The same JSON can be loaded for one import with **Load grouping rules** in the file step. When a scenario with rules is chosen in **Open data** or **Saved scenarios**, its rules are used for the zip; saving everything from an import that used rules keeps them too.

| Field | Meaning |
|---|---|
| `version` | always `1` |
| `exclude` | globs of paths in the zip to leave unchecked in the file step |
| `groups` | tried from the top; the first that matches decides the file's series (files of one series that also have the same format, shape and columns go into one table). `{ "match": glob, "series": name }` or `{ "match_re": regular expression on the file name, "series": name }`, where the name can use the regular expression's captures as `{1}`, `{2}`. `"series": null` keeps the file on its own. A file no rule matches is grouped automatically. A regular expression with a repetition inside a repetition, such as `(a+)+`, is rejected because it can freeze the browser |
| `fold` | `series` (default) or `folder`: how the file step folds the rows |

```json
{
  "version": 1,
  "exclude": ["*.pdf"],
  "groups": [
    { "match_re": "P05-\\d+_(.*)\\.shp", "series": "p05_{1}" },
    { "match": "readme.*", "series": null }
  ]
}
```

## 5. Turning a scenario into a pack

**Export** downloads `<defaultTable>.scenario.json`, a pack's scenario definition (`ScenarioDef`) with the title and description in your language and the `plan` as saved. The fields a pack needs but a saved scenario does not have are left empty: `id`, `group`, `publisher`, `version`, `licenseClass`, `license`, `attribution`, `homepage`. Fill them in and add the definition to the pack's `scenarios` (and its distributor to `scenarioGroups`); the pack does not load until they are filled in. A whole-zip scenario is downloaded as `scenario.scenario.json`, with `tables` (the same shape as §4) and its grouping rules as `seriesRules`.

A pack's whole-zip scenario is for files and URLs only: `tables` cannot be used with `plan`, `raster`, `acquire`, `ask`, `provides`, `detect` or `columnPreset`, and `seriesRules` only goes with `tables`. Each table's plan gets the same checks as a one-table scenario.

If you only want to share scenarios, use an **import pack** (`"kind": "import"` in `kazamap-plugin.json`) instead of a region pack. It has no area and holds only `scenarioGroups`, `scenarios`, `references` and `texts`; any other field (or a `bbox`) stops the pack from loading. Start from `plugin-api/template_import/` in the kazamap repository, which has one example scenario and its contract test. The steps are in kazamap's `docs/plugins/README.md` ("Import packs").

## 6. Scheduled imports of a whole zip

A zip at a URL can be imported again on a schedule as a whole: each time, the zip is fetched once, its files are grouped with the same rules, and each table is read the way it was saved. A new group of files (next year's, say) goes into a new table.

### Registering one

In the **Scheduled Import** tab of the destination step, turn on **Scheduled import** for a zip from a URL and choose **One for the whole zip** (the default) or **One per table** (each table fetches the URL on its own, as before). With **One for the whole zip**, the grouping rules and how every table is read are saved as a whole-zip scenario (named after the zip unless you give it a name; if you applied a whole-zip scenario and did not change it, that scenario is used as it is), and one schedule is registered when every table has been sent.

It can be one schedule only if the next runs would make the same tables as you see now. Otherwise **One for the whole zip** cannot be chosen, the reason is shown, and one schedule per table is registered:

- the URL is not a file to download (or a CKAN dataset), or the format is not one that is read before the import
- the tables go to two or more schemas, or replacing and appending are mixed (new tables count as replaced)
- a table's column names could not be read
- you moved files between tables in the file step (a whole-zip schedule groups them automatically), or a file you are not importing would also fit a way of reading (it would go into a new table)
- two groups have the same name, or a table would be read the way another table is read (tables with the same columns but different settings)

### Each run

A run goes through four stages: **Fetch** the URL, **Analyze** each file in the zip on the server, **Grouping**, and **Import** each table (one import job per table, in the same way as an import you start).

- A group that was a table when you registered goes into that table (with the name you gave it). A new group goes into a new table named after the group (`name_2`, `name_3`… if a table of that name already exists), and the schedule adds it to its tables
- A group that no way of reading in the scenario fits is not imported (it is listed in the run as a file not imported). Files the rules exclude are not imported either
- The run fails when nothing could be imported, when the fetch or the analysis failed, when the settings of a table could not be built with the way of reading that fitted, or when an import failed. Tables that were imported stay imported
- The notices are one per run (the failed tables listed). A run that succeeded is notified only when the last run failed (recovered), when it made a new table, or when there are files not imported and they differ from the last run
- Failed runs in a row stop the schedule, as for one table

The schedule can be changed, stopped, resumed and run now from the **Info** tab of any of its tables (it says "Updated together with n other tables by a whole-zip schedule"). **Schedules** in My account can also stop, resume and run it now.

### The runs

**View runs** (in the schedule of **Schedules** in My account, or in a table's **Info** tab) shows a run: the stage it is at and how far it has got, the tables (new ones marked, with the files, the rows and why one failed; **Job** opens the import), the files not imported and why, and the files the rules excluded. Choose an earlier run at the top. **Run now** opens the run it started.

![The runs of a whole-zip schedule](shots/light/schedule-run.webp)

### The API

| Request | What it does |
|---|---|
| `POST /api/imports/schedules` | `{ "scenario": { "uid" }, "source": { "type": "url", "url" }, "targets", "pattern", "timezone" }`: `targets` instead of `target` registers a whole-zip schedule (the scenario must be a whole-zip scenario) |
| `PUT /api/imports/schedules/:uid` | sending `targets` or `target` replaces the other |
| `GET /api/imports/schedules/:uid/runs` | the runs, newest first (`?limit=`, 20 by default, up to 100) |
| `GET /api/imports/schedules/:uid/runs/:run_id` | one run: the stage, the progress, the error, the summary of the grouping (`files`, `tables`, `unmatched`, `excluded`) and the imports |
| `POST /api/imports/schedules/:uid/run` | run now: `{ run_id, import_id }` (`import_id` is `null` for a whole zip) |

`targets` is `{ "schema", "if_exists": "replace" | "append", "tables": [{ "series", "table", "conflict_key"? }] }`: the schema, how the tables are written, and the table for each group (`series` is the group's name; `null` for groups without one, used in order). Only the owner of the schedule and administrators can see its runs.
