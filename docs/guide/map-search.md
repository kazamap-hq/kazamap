# Searching for a place on the map

> For: anyone who uses the search box at the top left of a kazamap map, and the administrator who decides whether street-level search is built.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/map-search.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

> **Status:** searching by typing a **name** (place names, towns, readings) is **switched off for now** and kept as a future feature, because input that skips a level (for example a county or a township) is hard to match with a plain database search. What works today is a **latitude/longitude** typed in the box (§3) and **browsing by division** (§1a). The sections below that describe name search (§2, §4, §5) describe the feature as it is built, not what the box does today.

## 1. What you get

- A magnifier at the top left of the map (the Data section's map and a table's map). Press it and it grows into an input box. It stays open while you move the map; **Esc** closes it
- You can type an **address**, a **place name** or a **latitude/longitude**. Pick a result (click, or the arrow keys and **Enter**) and the map moves there
- A result shows a small line under its name saying how precise it is (for example "city", "street", "latitude/longitude"). Where the result is an area (a city, a county), its outline is drawn as a thin line; where it is a point, a marker is placed. Both stay until you pick another result or press **×** (closing the box with Esc keeps them)
- It works **out of the box, with no import**. Search needs no white map and no downloaded data for the basics (§2). Building more detail (§4) only adds more places you can find
- What you type is sent only to your own kazamap server. It is not sent to any outside service

### 1a. Browsing by division

- Open the search box and press the **tree icon** at its right end. A dialog opens with a **list on the left and a map on the right**
- The list starts at the top level of the region and you drill down through the levels of the region pack's master list (for example, United States: state → county → county subdivision). The path you took is shown above the list; press a name in it to go back up
- Press a row to select it: its outline (or, for a town, its point) is shown on the map. If the row has a lower level, the list goes down into it. **Go here** moves the map you were looking at to the selected place
- The box above the list narrows the **current level** by a word (a part of the name; readings work too where a language pack adds them, from their start). It does not search the other levels
- Levels that have to be built (§4) appear only after they have been built in System settings; until then the list stops at the master list's last level

## 2. What can be found, and from where

| You type | Found when | Where it comes from |
|---|---|---|
| A place name (`Los Angeles`, `Cook County`) | always | the region pack's **master** list (for example, United States: states, counties and county subdivisions) |
| A latitude/longitude (§3) | always | read in the browser |
| A finer place (a town, a street) | the region pack has something to build, and "Build" in §4 has been done | the list the pack builds (a system table, not one of your tables) |

- Results are ordered: the master list first, then the built list. The same name is shown once
- Reference data you imported into your own database (for example TIGER tables) is **not** used by search. Search reads only the master list and what was built in §4, so it never depends on table names or imports you made
- Typing is matched at the **start** of a name or **anywhere** in it. With one or two characters only the start is matched, so a short input does not match everything. Three or more characters match anywhere (`Angeles` finds `Los Angeles`)
- If nothing matches, similar names are offered instead (§5), so a small misspelling still finds the place. Very short names can still be missed
- A postal code or a `1-2-3` style number is never read as a latitude/longitude (postal codes are not searched)
- A language pack can add **readings** of names (for example kana). See the pack's guide (§7)

## 3. Latitude and longitude

These are read as coordinates (and shown on the first row immediately):

- `35.68, 139.76`, `35.68 139.76`, `35.68,139.76`
- `139.76, 35.68` (if the first number is above 90 it can only be a longitude, so the order is swapped)
- With directions: `35.68N 139.76E`, `N35.68 E139.76`
- Degrees, minutes, seconds: `35°41'N 139°46'E`, `35°41′12″N`, `N35 41 12`
- A language pack can add its own ways of writing them (see the pack's guide, §7)

A value outside the range of a coordinate (latitude beyond ±90, longitude beyond ±180) is not read as a coordinate; it is searched by name instead.

## 4. Street-level search: "Build"

By default only the master list is searched. A region pack can offer a finer list (for example towns or street addresses) that an administrator builds once. Which packs have one, its size and its source are in the pack's guide (§7); the United States pack has nothing to build yet (search finds states, counties and county subdivisions, not street addresses).

- **During setup:** a card "Do you want to search the map down to towns and block numbers?" appears under the white-map card when your regions have something to build. It is off by default. When the setup is applied, the build runs in the background and its progress is shown on the apply screen
- **Later:** System settings → the "App" box. It shows each source, its size, an estimate of the time, when it was last built, and a button to build or rebuild
- The screen shows the download size and an estimate of the time before you start. Search keeps working **while it builds**, using the rows that exist; each source is written in one transaction, so the previous rows stay until the new ones replace them
- If you close the screen, the build continues on the server. If it fails, the reason is shown and the previous rows are kept
- The rows go into a system table. They are not added to your database's own schemas and do not appear in the table list

### Closed network

When the server cannot reach the internet (`import.scenario_fetch: false`), the setup card cannot be chosen. Download the files yourself (the screen lists them), then upload them from System settings → "App" — the same way the white map is built offline.

## 5. Misspellings

- If nothing matches the start or the inside of a name, similar names are offered instead (three or more characters), so a small misspelling still finds the place (`Los Angelas` finds `Los Angeles`). This is computed by the kazamap server itself, so it needs **no database extension** and works the same on any PostgreSQL (the `pg_trgm` extension is not used for it)
- Very short names are still easy to miss (`Ohia` for `Ohio`): a similar name needs at least 40% of its three-character pieces in common

## 6. Limits you should know about

- **A found point is a representative point, not a surveyed location.** A place without coordinates of its own falls back to a larger area, and the precision line says so
- House numbers are not searched (the finest level is what §4 builds)
- The area outline drawn for a result is a simplified shape (smaller file, not a legal boundary). If the white map has been built, the more detailed shape is drawn instead
- The first search after the server starts can take a few seconds for a large master list (the United States has about 40,000 rows); the next searches are fast
- Searching for a feature of your own layers (by a column value) is not part of this box

## 7. What region and language packs add

Region and language packs can add their own search features (more levels to browse, readings, ways of writing a coordinate, a finer list to build). Each pack explains them in its own guide. The guides of the packs in this kazamap are listed here (nothing is listed when the build has none):

<!-- kazamap:pack-guides search -->
