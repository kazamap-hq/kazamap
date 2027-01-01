# Screen tour

> For: everyone who uses kazamap.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/screen-tour.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> `:icon-…:` marks an icon on screen (shown as the icon in the in-app guide; the names are in `webui/src/components/guide_icons.tsx` as meaning names of `webui/src/resources/icons/index.ts`). data = Table, layers = Layer, map = Map, sql = Code, chat = Chat, jobs = Jobs, exports = Export, person = Account.
> Sources: `webui/src/views/main/index.tsx`.

---

## 1. The whole screen

After you sign in, this screen opens.

![The whole screen with Data open](shots/light/main-data.webp)

- **Header** (the very top): on the right are the icons for chatting with AI, the language and your account (§4)
- **Left rail**: switches between screens (Data, Layers, Map, SQL) (§2)
- **Left pane**: the list or controls for what you chose on the rail
- **Map on the right**: shows what you chose on the left on a map (§3)

The first time you sign in, a guided tour of the screen (the tutorial) is shown (§6).

## 2. Left rail

![The left rail](shots/light/rail.webp)

From the top: Data → Layers → Map. A table with a look applied is a layer, and layers stacked, named and saved are a map.

### 2.1 :icon-data: Data

The tables in the database are listed. Click a row to open that table as a table and a map ([Viewing and editing tables](tables.md)). Hover over a row to show its shapes on the map on the right.

- **Rescan database**: reads the tables in the database into the list again. Use it after changing tables or columns on the database side
- **Import**: makes a table from a file, a URL or open data ([Importing data](import.md))
- **New table**: makes an empty table with the columns you choose ([Viewing and editing tables](tables.md#sec-6))
- Filter by name with the search box above the list, and switch the grouping with "Schema" and "Group". Choose what the list shows with "Display"

When there are no tables yet, the same actions are shown as cards in the middle of the list, together with "Show … on a map". That card makes a table from the boundaries of the top level of your region (for example states in the U.S.) that come with kazamap, and opens it as a table and a map. The shapes are simplified (about 100 m); import the open data for precise ones.

Press and hold a row to select several. The selected tables are shown together on the map on the right, and "Add to map" at the bottom puts them on a map.

### 2.2 :icon-layers: Layers

Saved layers are listed: the ones saved with "Save as layer" from a table screen or SQL, and layers others have shared with you.

- Above the list, switch between All, Saved and Shared. Filter by where they come from with "Table" and "Query"
- Click a row to see it on the map on the right. The "…" at the right of a row lets you open it (edit its look), add it to a map, share it, rename it and more
- Press and hold a row to select several. "Add to map" at the bottom puts them on a map

More is in [Layers](layers.md).

### 2.3 :icon-map: Map

Saved maps are listed.

- Above the list, switch between saved maps (your own) and maps shared with you
- **New map**: makes a map with no name ("Untitled map") and opens it
- When a map is open, the left shows what is stacked on it (the top draws over). Add tables and layers with "Add to map", and save with "Save" above the map

Maps with unsaved changes show "● Unsaved" next to their name in the list. Changes stay with each map even if you move to another map.

More is in [Making maps](maps.md). Sharing is in [Sharing maps and layers](sharing.md), and printing and images in [Printing and exporting data](print-export.md).

### 2.4 :icon-sql: SQL

Write and run SQL. The result is shown as a table and a map, and "Save as layer" turns it into a layer as it is.

When SQL is turned off, it is not shown on the rail.

More is in [SQL](sql.md).

## 3. Left pane and the map on the right

- Drag the border between the left pane and the map on the right to change their widths
- On the Data screen, "Hide map" in the header closes the map to give the table more room. "Show map" brings it back
- At the top right of the map are buttons to zoom in and out, change the bearing and pitch, switch the basemap and more. The magnifying glass at the top left searches for a place ([Searching for a place on the map](map-search.md))

## 4. Header

Click the logo at the top left to go back to the screen that opens first (you can choose it under "Display" in My account).

On the right are the following. Some appear only when they can be used or have something in them.

| Item | Shown when | Click it to |
|---|---|---|
| :icon-chat: Chat with AI | The in-app AI can be used | Open a chat with AI on the right. Ask it to find tables, write SQL, draft imports and more ([The in-app AI](ai-chat.md)) |
| :icon-jobs: Jobs | You are an admin and server work (preparing blank maps, towns and so on) is running, or finished work is still listed | See the progress and results. "Open system settings" opens the related setting |
| :icon-exports: Exports | Exports are waiting, running or ready to download | Download the exported files |
| Role | You can use two or more roles (always in strict mode) | Switch the role used for the database |
| Language | Always | Switch the language of the screens |
| :icon-person: Account | Always | Open the account menu (§5) |

When you are signed in with the server admin account, "Using the server admin account" is shown too.

## 5. Account menu

Click :icon-person: at the top right to open it.

![The account menu](shots/light/account-menu.webp)

- The account you are signed in with (email address) is shown at the top
- **Manage users** and **System settings**: shown to admins only ([Managing users](users.md), [System settings](system-settings.md))
- **My account**: display settings, your imports and exports, API keys and more ([My account](personal-settings.md))
- **Tutorial**: shows the guided tour of the screen again (§6)
- **Guide**: opens the guide chapter for the screen you are on. On the table list it is "[Viewing and editing tables](tables.md)", on the SQL screen "[SQL](sql.md)". When you follow a link to another chapter inside the guide, "Back" at the bottom returns to the previous one
- **Sign out**

## 6. Tutorial

The first time you sign in, a guided tour of the screen is shown. After the overview, it points to the main buttons of the screen you have open (Data, Layers, Map or SQL) one by one. Each of the other screens shows its own part the first time you open it.

- "Next" (→ or Enter) moves forward and "Back" (←) moves back
- "Skip" or Esc ends it at any time. Once ended, it is not shown automatically again
- You can watch it again at any time with "Tutorial" in the account menu. At the end of a replay you can go on to the tours of the other screens

## 7. On narrow screens

When the screen is narrow (on a smartphone, for example), either the left pane or the map fills the screen. Switch between the map and the list with a button in the header. The header buttons fold their text and show only icons.
