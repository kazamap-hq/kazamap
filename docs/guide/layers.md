# Layers

> For: people who save a table or the result of SQL as a layer with a style, and use it again on maps.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/layers.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/layer/`, `webui/src/views/main/style_editor/`, `webui/src/views/main/style_export/`, `webui/src/locales/en_US/views/main/index.ts`, `webui/src/locales/en_US/views/main/style_editor.ts`, `webui/src/locales/en_US/views/main/style_export.ts`.
> What Style by offers is left to [Making maps](maps.md) §4. The details of tiles (simplification, seed, PMTiles, image tiles) are left to [Image tiles](raster-tiles.md) and [Private layer tiles](private-tiles.md); this guide only shows where they are.

---

## 1. What a layer is

A layer is a table (or the result of SQL) with a style and a name, saved. You can put it on many maps and change its style in one place.

- **Table layer**: draws one table
- **Query layer**: draws the result of SQL. Changing the SQL changes every map it is on

## 2. The layer list

Press Layers on the left rail to see the list of layers.

![The layer list, with a layer open and its style on the right](shots/light/layer-view.webp)

- Search at the top finds layers by name and by the second line
- All / Table / Query narrows by what the layer is made from
- All / Saved / Shared switches between your own layers and layers others shared with you (Saved by default)
- Filter by tags shows only the layers that have all the tags you choose

The second line of a row is "schema.table" for a table layer, and the first line of the SQL for a query layer.

Press a row to open the layer. The map on the right shows only that layer, and the style editor opens (§3). When nothing is open, rest the mouse on a row for a moment to see it on the map.

A notice may show next to the name:

| Notice | Meaning |
|---|---|
| The columns or name of the source table have changed | The source table's columns changed. ⋮ → Update structure fits the layer to the current columns |
| The source table can no longer be tracked / The source table has disappeared | The source table cannot be found |
| You do not have permission to view the source table | Your current role cannot read the source table |
| Choose a role again | In strict mode, a layer with no role recorded (made by someone with no role). Choose the role to use in the header, then press ⋮ → Edit → Save again with the current role |

## 3. Changing a layer's style

When you open a layer, the style editor shows on the right. At the top are Style settings and "Used in n maps". Press "Used in n maps" to see the maps this layer is on and open them.

Style by, the details and JSON work as on the map screen ([Making maps](maps.md) §4.2).

When you are done, press Save style (changes n maps) at the bottom. The look of every map this layer is on changes. Maps that have their own style for this layer do not change (their number is shown).

If you move to another layer or screen without saving, you are asked "You have unsaved style changes. Discard them?".

A layer shared with you as view only cannot have its style saved. Add it to a map, and you can give it that map's own style.

## 4. Making a layer

### 4.1 From a table

Press Save as layer above the map on the table screen ([Viewing and editing tables](tables.md)). It is saved with the colors the map shows now.

In the dialog, choose New or Update an existing layer.

- **New**: give the Layer name. If the table is filtered, Include the filter makes a layer that draws only the rows that match. If there is a map you opened last, Add to the map "(name)" also puts it on that map
- **Update an existing layer**: choose the layer to update. The number of maps that use it is shown (they all change). Unchecking Replace the style with the current display keeps the layer's style. The layer's URL does not change

You can also make one from a table's row in the list of a map ([Making maps](maps.md) §4.1 and §7.2).

### 4.2 From SQL

Run SQL, then press Save as layer for the result. It becomes a query layer that draws all the rows of the result.

- It cannot be pressed when the result has no geometry column
- When the result has two or more geometry columns, choose which one to draw

### 4.3 Editing a query layer's SQL

The layer's ⋮ → Edit SQL opens a dialog to edit the SQL of that layer. It runs right away and shows the result.

- Save: changes this layer. Every map it is on changes
- Save as a new layer in the ▾: saves it as another layer. If the map you have open has this layer, Replace it in the map "(name)" puts the new layer in its place on that map

On a query layer shared with you, it is Open SQL, and saving makes a new layer of your own. A layer shared with the SQL hidden cannot be opened.

## 5. Layer actions

The ⋮ of a row has these actions:

| Action | What it does |
|---|---|
| Open | Opens the layer (§3) |
| Add to map ▸ | Choose a map to add it to ([Making maps](maps.md) §2.3) |
| Open table | Opens the source table |
| Edit SQL | Changes the SQL of a query layer (§4.3) |
| Rename | Changes the name |
| Duplicate | Makes a layer called "Copy of (name)" |
| Edit ▸ Edit tags | Adds tags (type and press Enter; up to 32) |
| Edit ▸ Use the current view as cover / Remove cover | The picture of the row in the list and of the card for a public link. Shown while the layer is open |
| Edit ▸ Save again with the current role | Rebuilds and saves the layer with the role chosen in the header (when strict mode shows "Choose a role again") |
| Tiles ▸ | Settings of the tiles drawn on the map ([Image tiles](raster-tiles.md), [Private layer tiles](private-tiles.md)) |
| Share ▸ | [Sharing maps and layers](sharing.md) |
| Export ▸ Export style | §7 |
| Export ▸ Export data… | [Printing and exporting data](print-export.md) §4 |
| Update structure | Fits the layer to the current columns when the source table's columns changed |
| Delete | Deletes the layer. The tile URL of this layer stops working |

On layers others shared with you, fewer actions show ([Sharing maps and layers](sharing.md) §6).

## 6. Selecting several to make a map

In the layer list, you can select several layers and add them to a map together.

- To select: long-press a row (it fills from the left), press the picture at the left of a row, or press a row with ⌘/Ctrl
- While two or more are selected, pressing a row selects or deselects it. The pictures at the left show numbers in the order you selected, and "Showing n layers" shows at the top
- On the map on the right, they are stacked in the order you selected (the last one on top)
- Clear all or Esc stops selecting

Press "Add n to map" at the bottom left and choose the map to add them to ([Making maps](maps.md) §2.3).

Tables on the Data screen can be selected the same way.

## 7. Exporting the style

Exports how a layer or a map looks, in a form other map libraries and apps can use.

Where: the layer's ⋮ → Export → Export style, ⋮ at the top of a map → Export style, or the export button at the top of the style editor.

| Format | What you get |
|---|---|
| MapLibre, Mapbox | A style JSON |
| kazamap format | A MapLibre style whose layers are in the kazamap format, with comments (JSON5). MapLibre itself cannot read it |
| Flutter, React Native | Sample code |
| CartoCSS | CartoCSS |

- The saved style is exported. Changes you have not saved are not included
- You can choose whether to include the basemap, Simplify, and so on
- An exported style can be pasted into the JSON tab of the style editor. Only the layers from kazamap are taken, not the basemap or Simplify. The visible zoom range, fonts and opacity stay as they were exported
- A layer shared with the SQL hidden cannot be exported
