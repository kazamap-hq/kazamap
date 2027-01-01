# Making maps

> For: people who put tables and layers together on a map and save it.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/maps.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/map/`, `webui/src/views/main/style_editor/`, `webui/src/locales/en_US/views/main/index.ts`, `webui/src/locales/en_US/views/main/style_editor.ts`.
> The first walk-through (New map → Add to map → Graduated → Save) is left to [Getting started](getting-started.md) §3–§5; this guide goes part by part. Sharing is in [Sharing maps and layers](sharing.md), printing and images in [Printing and exporting data](print-export.md), and searching in [Searching for a place on the map](map-search.md).

---

## 1. The map list

Press Map on the left rail to see the list of saved maps.

- Search maps at the top finds maps by name
- Saved maps / Shared with me switches between your own maps and maps others shared with you
- The picture at the left of a row is the map's cover if you took one, otherwise the symbols of its layers
- A map with changes you have not saved shows "● Unsaved"
- The newest updates come first

Press a row to open the map. Rest the mouse on a row for a moment to see the map on the right.

The ⋮ at the right of a row has these actions:

| Action | What it does |
|---|---|
| Rename | Changes the name and saves it right away |
| Duplicate | Makes a map called "Copy of (name)". The map you have open stays open |
| Share | [Sharing maps and layers](sharing.md) |
| Export ▸ Export style | Exports how the map looks, for other map libraries ([Layers](layers.md) §7) |
| Delete | Deletes the map. Its layers and tables are not deleted |

On maps others shared with you, some of these (Rename, Share, Delete) do not appear ([Sharing maps and layers](sharing.md) §6).

## 2. Making a map

### 2.1 A new map

Press New map in the map list. An "Untitled map" opens. You name it later (§7). If a map with that name exists, it gets a number, such as "Untitled map (2)".

### 2.2 Add to map

1. Press Add to map at the top left
2. Check tables on the Data tab and layers on the Layers tab. What you check shows on the map on the right
3. Press Add (n)

- Your checks stay when you switch tabs, so you can add tables and layers together
- Things already on this map, and tables without a column that can be drawn (a geometry column), cannot be chosen
- What you add goes to the top of the list (drawn over everything else)
- A table gets a color that suits the basemap and is not used yet

### 2.3 Adding to a map from other screens

You can also add from the Data and Layers screens.

- ⋮ of a row → Add to map
- Select rows and press Add to map at the bottom left (with several, "Add n to map". How to select: [Layers](layers.md) §6)

Both show a list of maps to add to. New map makes a new map and adds to it. Choose while viewing the map lets you see each map while you choose.

When it is added, you see "Added to "(map name)"". The map is not saved yet. Press Go to the map to open it and save it (§7).

## 3. What is on the map

When a map is open, the left shows On this map (top draws over).

![The map screen. What is on the map on the left, the map on the right](shots/light/map-view.webp)

Each row has, from the left:

- **Handle**: drag to change the order. You can also select the row and use the ↑↓ keys
- **Eye**: show or hide on the map
- **Color square**: change how it looks (§4). A table's row has a dotted square
- **Name**
- **Opacity**: appears when the mouse is on the row. 10–100%, only for this map (the layer's style does not change). Below 100%, the value (such as "40%") always shows
- **⋮**: more actions

Press a row to move the map to its extent.

What is in the ⋮:

| Action | What it does |
|---|---|
| Zoom to | Moves the map to its extent |
| Open table | Opens the source table ([Viewing and editing tables](tables.md)) |
| Edit SQL | Changes the SQL of a query layer ([Layers](layers.md) §4) |
| Edit style | Changes how it looks (§4) |
| Make a layer | Makes the table's row into a layer (§4.1) |
| Duplicate | Copies a layer shared with you into a layer of your own and puts it in place of this row |
| Reset changes | Stops this map's own style (§4.3) and goes back to the layer's style |
| Remove from the map | Takes it off this map. The layer and the table are not deleted. Right after, Undo brings it back |

A second line may show under the name:

| Second line | Meaning |
|---|---|
| Table  schema.table_name | A table that is not a layer |
| This map's style | This map has its own style for it (§4.3) |
| This map's style (doesn't fit) | The layer's columns changed or similar, so this map's own style cannot be used. It is drawn with the layer's style |
| No rows (empty table) | The table has no rows |
| 0 features | There are rows, but all their shapes (the geometry column) are empty |
| Deleted layer (removed when you save the map) | The layer was deleted, or you have no permission to see it |
| Layer you cannot see | You cannot see it with your current role. The reason shows with it ([Sharing maps and layers](sharing.md) §7) |

## 4. Changing how it looks

Press the color square of a row to open the style editor on the right. Changes show on the map right away.

### 4.1 The color of a table's row

For a table that is not a layer, you can only change the colors of Single color (Line color, Fill color, Fill opacity).

To color by steps or categories, press Make a layer… at the bottom and give the layer a name. The row is replaced by that layer, and all the Style by choices can be used. The layer is made right away, but the map is not saved yet.

### 4.2 Style by

Style by chooses how it is colored.

| Style by | How it is colored | What you choose |
|---|---|---|
| Single color | With one color | Color, Fill opacity, Outline width, Line width, Point size (depending on the shapes) |
| Graduated | In steps by the values of a numeric column | Column, Method (Quantile, Equal interval, Natural breaks (Jenks)), Classes (2–10), Palette |
| Categorized | A color for each value of a column | Column, Categories (1–20, most frequent first), Palette |
| Heatmap | How dense the points are, as a heatmap (points only) | Radius, Intensity, Opacity |

- Graduated and Categorized show on the map a moment after you change a value. "Values used: n" tells how many rows the breaks were computed from
- Reverse turns the order of the colors around. In Graduated, Smooth (interpolate between breaks) blends the colors between the breaks
- For polygons, Extrude by height raises each shape by the value of a column. Tilt the map with 3D at the top right to see it in 3D
- Undo and redo are the buttons at the top, or ⌘/Ctrl+Z and ⇧⌘Z/Ctrl+Y

In the details (sublayers and properties), you can stack ways of drawing (sublayers) and adjust them finely.

- **Label**: + Label puts text on the map. Choose the column to show and the font
- **Outline**: + Outline adds an outline to polygons
- Each property is set as Fixed, Zoom (changes with zoom) or Data (changes with the values of a column)

On the JSON tab, you can edit the style as JSON.

### 4.3 This map's style, and applying it to the original layer

A style you change on the map screen goes **to this map only**. The second line of the row shows "This map's style", and the map shows "● Unsaved". It stays when you save the map (§7). The original layer's style does not change, so other maps that use the same layer are not affected.

To change the other maps that use the same layer too, press Apply to the original layer (changes n maps)… at the bottom of the style editor.

- The confirmation lists the maps whose look will change, with the number of other people's maps
- Apply saves it to the layer right away (it stays even if you do not save this map)
- Other maps that have their own style for this layer do not change

You can also open the layer itself and change its style ([Layers](layers.md) §3).

A layer shared with you as view only cannot be applied to the original layer. You can still give it this map's own style.

## 5. Basemap, legend, sources and minimap

### 5.1 Basemap

Choose the basemap with the grid button in the column of buttons at the top right of the map. You choose from the basemaps the administrator made available. If there is only one, the button does not show.

The basemap you choose on the map screen goes into that map (the map shows "● Unsaved", and it stays when you save).

A yellow dot on the basemap button means a blank basemap built from region data of an older year. It can be used as it is until the administrator rebuilds it or downloads a newer one.

### 5.2 Legend

The legend of the visible layers shows at the bottom right of the map. Graduated and Categorized show each step.

- Drag the top of the legend to move it. Double-click to put it back
- You can collapse and expand it. It collapses by itself while the style editor is open and when the map is narrow
- This browser remembers where you put it and whether it is collapsed

### 5.3 Sources

Sources at the bottom right of the map lists the attribution of the basemap and the data. Copy and Copy all copy it. When you take a map out of kazamap (as an image, in print, by publishing it), include this attribution.

### 5.4 Minimap

When you zoom in, a small map (the minimap) shows at the bottom left, above the scale. It shows the extent of what is on the map, with a frame for where you are looking.

- Press the minimap to move the map there. You can also drag the frame
- The button at its top left fits the map to the whole extent
- The button at its top right collapses and expands it
- It does not show when the whole extent fits in the current view, or when the map is narrow

## 6. Looking at features

### 6.1 Pressing a feature

Press a feature on the map to see its values in a small window. You can move the window and change its size.

- When features overlap, a list at the top shows "Layer name: key" (from the top layer, up to 50). The button at the right of an item zooms to that feature
- Below, the columns (by display name) and their values are shown
- Pressing the map while the window is open closes it

If thin lines or small points are hard to press, set Feature click area to Include nearby in [My account](personal-settings.md).

### 6.2 Label fields

Label fields at the top right of the map sets, for the top visible layer:

- **List labels**: columns shown instead of the key in the list of features you pressed
- **Map labels**: a column shown as text on the map (one)

This is for looking at it on this screen and is not saved with the map. To keep text on the map, use + Label in the style (§4.2).

## 7. Saving

### 7.1 Saving and naming

Press Save at the top of the map to save it. It can be pressed only when there are changes.

- Change the map's name with the pencil next to it. A new name is saved right away
- The map's view (its center and zoom) is saved as it is when you save. Only moving the map does not make it "● Unsaved"
- Save as in the ▾ next to Save saves it under a name as a new map and opens it. The changes you had not saved on the original map are discarded

### 7.2 When there are tables

If the list has rows of tables that are not layers, a dialog shows before saving. Tables (n) → Make them layers and save together is checked, and you can change the layer name for each table.

If you uncheck it, the table rows do not go into the saved map (they stay in the list on this screen).

### 7.3 Changes you have not saved

This browser keeps the changes you have not saved, for each map. They stay when you open another map or another screen, and when you reload the page. You are not asked when you leave.

- A map with unsaved changes shows "● Unsaved" in the list
- If you undo the changes by hand until it is the same as the saved map, "● Unsaved" goes away
- There is no button to discard all changes. To get rid of them, undo them by hand or use Save as to make a new map

If this map was saved first in another tab or on another device, saving tells you "This map was saved elsewhere first". Opening it again reloads the saved map. If you cancel, your changes stay and you can use Save as.

### 7.4 Saving a map shared with you

On a map shared with you as view only, the save button becomes Save a copy. It saves a copy as your own map. A map shared with you to edit is saved as usual.

## 8. Cover

⋮ at the top of the map → Use the current view as cover makes the current view the map's cover. The cover becomes the picture of the row in the list, and is used on the card when a public link is posted ([Sharing maps and layers](sharing.md) §8). Every visible layer is in the picture, so hide the layers you do not want to show before you take it.

Remove cover stops using it.
