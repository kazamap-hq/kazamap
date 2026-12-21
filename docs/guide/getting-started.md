# Getting started: make a map from open data

> For: people using kazamap for the first time.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/getting-started.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> The steps were run end to end on the screenshot stack (`docs-site/scripts/shots`).
> The example data differs by language: this English guide uses Natural Earth's countries from the core (anyone in any country or region can fetch it); the Japanese translation uses the projected population 1 km mesh of Tokyo from the National Land Numerical Information. Section numbers and screenshot names are the same; what the screenshots show follows each language's example (`POPULATION_EXAMPLES` in `seed.mts`).
> The `map-steps` and `map-share` screenshots are of a map the screenshot seed makes through the API (the graduated style copies the shape the screen makes; the breaks are computed from the data).

---

## 1. What you will do

Import the countries of the world (Natural Earth), color them by population, and share the map with others. It takes about 10 minutes.

1. Import open data (§2)
2. Add it to a new map (§3)
3. Color by population (§4)
4. Save the map (§5)
5. Share it (§6)

The names of the parts of the screen are in [Screen tour](screen-tour.md).

**Before you start**:

- Importing needs a schema you can write to. If "Import" can't be clicked, ask your administrator
- Open data is fetched from its distributor by the kazamap server. If the server can't reach the internet, import a file you downloaded from the distributor instead (end of §2)

## 2. Import open data

1. Click "Data" on the left rail, then "Import" at the top, then "Open data"
2. In the list, under **Natural Earth**, click **Admin 0 – Countries (1:10m)**
3. Leave "How to get the data" at **Fetch automatically**
4. Leave "Countries and territories" empty to import the whole world (about 5 MB). Choose countries there to import only those

![Importing open data with Natural Earth's countries chosen](shots/light/import-public.webp)

5. "Schema" and "Table name" can stay as they are (the default is `ne_countries` in `public`)
6. Click "Fetch and import"

The progress is shown. When it says "Imported 1 table", it is done. "Open the table" shows the imported table and its map. The import goes on even if you leave this screen.

Below the data you see its version, license and attribution. Natural Earth is in the public domain, and credit is optional. For data that asks for attribution, write the attribution whenever the map leaves kazamap, such as when you publish it with a public link or print it or save it as an image to give to others (the attribution is also kept in the imported table's information). Some data shows a checkbox asking you to confirm its conditions of use.

If the server can't reach the internet, choose "From a file" under "How to get the data" and give the zip you downloaded from the distributor's page.

## 3. Add it to a new map

1. Click "Map" on the left rail, then "New map". A map with no name ("Untitled map") opens
2. Click "Add to map"
3. On the "Data" tab, check the table you imported and click "Add (1)"

The countries appear on the map. One row for the added table appears in the list on the left. The parts of the map screen are in [Making maps](maps.md).

## 4. Color by population

1. In the row on the left, click the colored square to the left of the name. The style editor opens on the right
2. Click "Make a layer…", give the layer a name and click "OK" (Graduated and Categorized can be used once it is a layer)
3. Under "Style by", click **Graduated**
4. Under "Column", choose **pop_est** (estimated population)

Countries with more people get darker colors. Changing "Method", "Classes" or "Palette" shows on the map right away.

![The map colored in steps by population, with the style editor](shots/light/map-steps.webp)

This change applies only to the map you have open. To apply it to every other map that uses the same layer, click "Apply to the original layer". ([Making maps](maps.md) §4.3, [Layers](layers.md))

## 5. Save the map

1. Click "Save" above the map
2. Click the pencil next to the name, give the map a name (for example "World population") and click "OK"

Saved maps are listed under "Map" on the left rail. When a map has unsaved changes, "● Unsaved" is shown next to its name.

## 6. Share it

1. Click "⋮" (Map actions) at the top right of the map, then "Share…"
2. Choose under "Share with"
   - **Everyone: view**: everyone who can sign in to kazamap can see it
   - **Everyone: edit**: they can also change its name and style (not the data)
   - **Choose people**: choose people, and whether each can view or edit
3. Click "Update sharing"

![The map sharing dialog](shots/light/map-share.webp)

Your own layers on the map are shared for viewing along with it. (Other people's layers stay hidden from anyone they aren't shared with.)

To show it to people who are not signed in, click "Create a public link". Anyone with the link can see the map without signing in (view only). The columns people opening the link can read are listed in the dialog. To hide some of them, remove them with "Narrow the columns".

More about sharing is in [Sharing maps and layers](sharing.md).

## 7. What to read next

- [Screen tour](screen-tour.md): the rail, the header and the account menu
- [Importing data](import.md): files, URLs, existing tables, scenarios
- [Viewing and editing tables](tables.md): the table and its map, editing rows and shapes
- [Making maps](maps.md): what is on a map, styles, basemaps, saving
- [Layers](layers.md): making layers, their style, query layers
- [Sharing maps and layers](sharing.md): choosing who, public links
- [Printing and exporting data](print-export.md): print, PDF, images, exporting to files
- [Searching for a place on the map](map-search.md)
- [SQL](sql.md): look into data with SQL, show it on a map, make it a layer
- [The in-app AI](ai-chat.md): ask the AI to look into data and make drafts
- [My account](personal-settings.md): display settings, API keys and more
