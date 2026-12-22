# kazamap design on one page

For people who open an issue, and for the AI assistants that help them write one. It explains what kazamap is built around, so that a request can be written in a form that fits.

You do not need to read this to report a bug. If you are unsure whether an idea fits, open the issue anyway and describe what you want to do.

## What kazamap is

A WebGIS that people run on their own server, on top of PostgreSQL / PostGIS. The data stays in PostgreSQL as ordinary tables. kazamap adds the screens, the import pipeline and the tile server around it.

- **Anyone can try it.** The default screens are for people who are not GIS or database specialists
- **An idea is not turned down only because it is a nuisance to build or not to our taste.** What decides is the four rules below and safety
- **Specialist needs go into separate packages** rather than into the default screens

## Four rules that do not change

| Rule | What it means for a request |
|---|---|
| **It runs on managed PostgreSQL** (Amazon RDS and the like) | Code inside the database is SQL and PL/pgSQL only. No extension of our own, and none that RDS does not offer |
| **It does not intervene in your database** | No triggers on your tables, and no changes to your schemas or table definitions. kazamap keeps its records in its own schemas |
| **IDs do not come from sequences** | Rows get a UID (`XXXX-XXXX-XXXX-XXXX`), so dump and restore, replication and repeated inserts keep working |
| **Hot paths are written in Rust** | Heavy computation belongs in the application, not in the database |

A request that needs one of these broken cannot be accepted as written, but the goal behind it often can be reached another way. Please describe the goal, not only the method.

## How the parts fit

```
browser ── webui (React, MapLibre) ──┬── api ────────── PostgreSQL / PostGIS
                                     │    └ workers: import, export      │
                                     └── tile-server ────────────────────┘
                                          └ render (Rust): image tiles
```

- **Import**: a file, a URL or a public dataset is read, checked and written as a table
- **Table**: browsed and edited in a grid next to the map. Tables made with "Keep history" keep every version of a row
- **Layer**: a table or a SELECT, with a style. **Map**: layers on a basemap
- **Tiles**: read directly from the table, or from a cache table that is swapped in when it is rebuilt
- **Packs**: what belongs to one country or language (public data, coordinate systems, address search, translations) lives in a [pack](plugins/README.md), not in the core

## Permissions

- What a person can read or write is decided by **PostgreSQL roles and grants**. kazamap does not add a second permission system for data
- **Simple mode** (default) uses one connection, and is the easy way to start. **Strict mode** connects with a login per database role, and SQL written by users runs `READ ONLY`
- Limits on traffic and request rates belong in front of kazamap (a WAF or a proxy)
- Nothing is sent outside by default. There is no telemetry

## Questions that come up often

| Request | Answer |
|---|---|
| "Update a layer when another tool changes its table" | The data screen reads the table directly, so it shows the change. A saved layer keeps its tiles in a cache, and without a trigger kazamap cannot notice the change by itself. Use **Update structure** in the layer's menu ([details](guide/existing-db.md)) |
| "Use extension X" | Only if Amazon RDS offers it. Otherwise, say what you want to do with it |
| "Add my country's data" | Write a [pack](plugins/README.md). Pack repositories accept pull requests |
| "Here is a patch" | Pull requests to this repository are closed ([CONTRIBUTING.md](../CONTRIBUTING.md)). Describe the change in an issue |

## Writing the issue

1. **What you want to get done**, and where you get stuck today
2. **Your setup**: the version, bundled or existing database, simple or strict mode, sign-in method, packs
3. For a bug, **the smallest steps, SQL or file** that show it
4. An idea of how it could work, if you have one

Leave out what can be read from the code. If an AI helped you, check that the steps really happen on your kazamap, and mark guesses as guesses. Never include passwords, keys, real user data or personal information, and report vulnerabilities [privately](../SECURITY.md).

## More

- [User guide](https://docs.kazamap.com) · [Writing a pack](plugins/README.md) · [How the project is run](../GOVERNANCE.md)
- [AGENTS.md](../AGENTS.md): the rules for agents that work on the code
