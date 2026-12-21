# Public data research for <country or region> (source material for the <id> pack)

> The Japanese translation is in the ja_jp pack (plugins/all_jp/ja_jp/docs/plugins/調査の雛形.md).

<!--
Template for a region pack's research table (step 2 of docs/plugins/README.md). Copy it, fill in the <…>, and delete sections you do not need.
-->

> Date of research: **YYYY-MM-DD**. Public pages and terms were read with curl, and download URLs were confirmed with HEAD (the data itself was not downloaded; for zips only the central directory at the end was read with Range, and only small files such as the first few KB to 1 MB of .prj, .cpg and .dbf were inspected). No login, account creation, API key request or form submission was done.
> **Publisher pages, URLs and terms change.** When they do, update this file and the pack definitions. Anything not confirmed is marked "unconfirmed".
> <If any publisher could not be reached, where from and how it failed>

## 0. Common pitfalls (things that affect import)

| Pitfall | Where | What to do on the import side |
|---|---|---|
| <No EPSG in .prj, ESRI name only (`GEOGCS["GCS_…"]`)> | <dataset> | <Map to <number> via the SRID table / hints> |
| <No .cpg, DBF LDID> | | <Default in `encodings`> |
| <Leading zeros / digit count in codes> | | <Keep as text, turn into keys with a code key> |
| <Column names truncated to 10 characters (Shapefile)> | | <Recommend GeoPackage, rename columns> |
| <Version appears in URL / file name / column names> | | <Keep the constant in one place> |
| <Size of a single file (over 1 GiB)> | | <Split by scope> |
| <Zip inside a zip, folders> | | <Folder-qualified path in entry> |
| <Boundary policy (disputed areas, overseas territories)> | | <Write it in boundaryPolicy> |

## 1. <Publisher> (<agency name>)

- Entry point: <URL>. <Login required or not>
- **Latest version**: <version, date; where it was confirmed>
- **Download URL**: `https://<host>/…/{scope}…zip` (redirect target: <host>)
  - Scope: <one file for the whole area / per state (list of values: <source>)>
  - Contents (actual directory listing): <.shp/.shx/.dbf/.prj/.cpg, folders>
  - .prj: <contents> → **<SRID>** (confirmed with EPSG: <name>)
  - Text encoding: <.cpg contents, LDID>
- **License** (<URL of the terms page>):
  - <License name and version>. Proposed class: `<public_domain / open / commercial_ok / noncommercial / partial / usage_dependent>`
  - Attribution: <wording required by the terms; a proposal if none>
  - Conditions / prohibitions: <commercial use, modification, redistribution, use abroad>
- **Boundary policy**: <de facto control / the country's or region's own claim / whether disputed areas are included>
- Columns (actual DBF): <column names and types; code columns, name columns>

### 1.1 <Dataset 1> (HEAD ✓ means a 200 response was confirmed)

| Dataset | URL | Size | HEAD | Rows / notes |
|---|---|---|---|---|
| <state> | `https://…` | <bytes> | ✓ | <rows> |

## 2. <Publisher 2>

## N. What the kazamap import side needs

<Things that may need to be added to the core (missing extension points, anything biased toward a particular country or region). Do not change the core on your own; use this as material for discussion>

## N+1. Proposed priority for turning into scenarios

1. <Boundaries joinable by code (become reference data)>
2. <…>

## N+2. Unconfirmed items

- <What could not be confirmed, and why>
