# Sharing maps and layers

> For: people who show their maps and layers to others, or work on them together.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/sharing.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/share/`, `webui/src/views/public_view/`, `webui/src/locales/en_US/views/main/share.ts`, `api/src/manager/shares.ts`, `api/src/service/public.ts`.
> The layers passed on with a shared map are, as the api does it, only the map owner's own layers (the dialog's wording matches).
> Make tiles public in strict mode is left to [Private layer tiles](private-tiles.md). The cards in social media have not been checked on real services yet, so only when they appear is written.

---

## 1. What sharing allows

You can share maps and layers with other people. For each person, choose View or Edit.

| | View | Edit |
|---|---|---|
| Open, place on their own map, duplicate | ✓ | ✓ |
| Change the name, style, tags and cover | − | ✓ |
| Change what is on a map | − | ✓ |
| Change the data (the table's rows, a query's SQL) | − | − |
| Change who it is shared with, delete it | − | − |

Only the owner and administrators can change who it is shared with, and delete it.

## 2. Opening the Share dialog

The Share dialog is only there for the owner and administrators.

- **The open map**: ⋮ at the top of the map → Share… (saved maps only)
- **The map list**: ⋮ of a row → Share → Share…
- **The layer list**: ⋮ of a row → Share → Share…

![The Share dialog of a map](shots/light/map-share.webp)

## 3. Choosing who

Under Share with, choose one of these.

| Choice | Who |
|---|---|
| Not shared | Only you (and administrators) |
| Everyone: view | Everyone who can sign in to this server can view it |
| Everyone: edit | Everyone who can sign in to this server can edit it |
| Choose people | Only the people you choose. Choose View or Edit for each |

Everyone and Choose people cannot be used together. When you switch and save, the other is removed.

**Choose people**:

1. Type two or more letters in Search by name or email to see candidates. Before you type, Recently shared with is shown
2. Press a candidate to add them. View is the default. Choose View or Edit for each person
3. To remove someone, press the "−" of their row

People who have been suspended show "Suspended" (the share stays, but they cannot use it).

For a **query layer**, you can choose Hide the SQL (they cannot duplicate it either). They then cannot see the SQL, duplicate it or export its style.

Finally, press Update sharing.

### 3.1 The layers passed on with a map

When you share a map, the **map owner's layers** on it are passed on as view only too. They can open the map and see them without each layer being shared. Layers seen only through a shared map do not show in their layer list.

If the map has layers of other people on it, someone that layer itself is not shared with sees it as "Deleted layer".

### 3.2 Notices after saving

After saving, the number of people who cannot see it may show in yellow. The sharing is saved.

- **People who have not chosen a role**: they can see it once they choose a role in the header
- **People with no roles they can use**: they cannot see it until an administrator assigns a role
- **People who have layers they cannot see with their current role**: see §7

Their rows also get an icon; rest the mouse on it to see why.

## 4. Removing a share

When you remove someone with "−", or choose Not shared, and press Update sharing, you are asked to confirm. Remove and save removes them.

Even after a share is removed, tile URLs of the map already handed out keep working until the layer is deleted or the cache expires.

## 5. Public link

To show it to people who are not signed in, use a public link. It is at the bottom of the Share dialog, under Public link. A map and a layer can each have one.

1. Press Create a public link
2. Copy it with the button at the right of the URL, and give it to people

- **Regenerate**: makes a new URL. The old URL stops working
- **Stop**: makes the URL stop working

People who open the link can read the values of the columns listed in the dialog. Your own layers have Narrow the columns, to leave out the columns you do not want to show.

If the screen address set in the system settings differs from the address you have open, the URL "To open from another URL" is shown too.

### 5.1 What people who open the link see

- The map's name at the top and the map below. There are a legend and a basemap switcher (switching is not saved)
- There is nothing to edit, save or share, and pressing a feature shows no values. It is the same for people who are signed in
- A map's link shows **the saved map**. Changes not saved do not show. It starts at the view that was saved
- A layer's link opens at the extent of the data when the link was made (or regenerated). If the extent of the data changes a lot, regenerate it
- A map's link shows every layer on the map, whoever owns it

Links that do not open (stopped, from before a regeneration, of a deleted map or layer, or public links not allowed) all show "This link doesn't open. It may have been stopped or regenerated.".

### 5.2 When a public link cannot be made

- **"Public links are turned off in the system settings"**: the administrator has turned public links off. New links cannot be made and existing links do not open
- **No role chosen in strict mode**: links can be made once the administrator chooses the role for public links in the system settings. In strict mode, only the layers that role can read are shown

You can always copy and stop a link that already exists.

### 5.3 Using a public link in your own web page

A public link can also be read as a MapLibre style, to show the map in a page of your own. Take the part after `/p/` from the URL of the link, and put it in this URL:

```
https://map.example.com/api/public/<the part after /p/>/style.json
```

```js
new maplibregl.Map({ container: "map", style: "https://map.example.com/api/public/<the part after /p/>/style.json" })
```

- No sign-in and no API key are needed, and pages on any site can read it. It shows what the link shows
- The basemap of the map is included. A layer's link has no basemap
- If the basemap's style is on a server in your own network that kazamap may read (`import.url.allow_private_cidrs` in the [Configuration reference](config-reference.md)), the contents of that style can be read by anyone with the link. Do not use such a basemap on the map if the style must stay inside
- When you regenerate or stop the link, the old URL stops working. Pages that already loaded it keep the layers' tile URLs
- The administrator needs to have set the screen address ([The address of the kazamap screen](public-url.md))
- `style.json5` in place of `style.json` gives the same style in kazamap format ([API reference](api-reference.md) §6.1)

## 6. What the people you share with see

**Lists**:

- In the map list, Shared with me shows maps shared with them. The second line shows "From (name) · View only" or "From (name) · You can edit"
- In the layer list, Shared shows layers shared with them

**An open map**:

- "From (name) · View only" or similar shows next to the name
- With view only, the save button becomes Save a copy, which saves it as their own map. They cannot rename it
- With edit, they save as usual and can rename it
- There is no sharing action

**Actions**:

| Action | View | Edit |
|---|---|---|
| Open, add to map, duplicate | ✓ | ✓ |
| Name, style, tags, cover | − | ✓ |
| Open SQL (query layers) | ✓ (saving makes a new layer of their own) | ✓ (the same) |
| Export data, tiles, share, delete | − | − |

A query layer shared with the SQL hidden cannot have its SQL opened, be duplicated or have its style exported.

A shared layer on a map can be replaced by a layer of their own with Duplicate in the ⋮ of its row ([Making maps](maps.md) §3).

## 7. How it relates to permission to see the data

Sharing is about being able to open a map or layer. It is separate from permission to read the database tables.

**Strict mode**: each time it is opened, it is checked with the viewer's current role. Layers they cannot read are not passed on, and the map shows "Layer you cannot see" with the reason.

| Reason | Meaning |
|---|---|
| Your current role has no permission | Your current role cannot read the source table |
| Row-level security applies | Layers that read a table with row-level security are not passed on |
| Choose a role to see it | Choose a role in the header to see it |
| Could not be checked with your current role | The check failed |

Switching roles in the header changes what is shown. Rows they cannot see stay when they save the map.

**Simple mode**: the dialog shows "They see it with your permissions.".

- A query layer is drawn with the owner's role. They also see columns and rows they could not read in the database
- A table layer does not show on the map if the source table is not visible to their role ("Cannot be shown on the map · The source table is not visible to your current role")

## 8. Covers and the card when a link is posted

Maps and layers can have a cover ([Making maps](maps.md) §8, [Layers](layers.md) §5). The cover is the picture of the row in the list.

When you post a public link in social media or chat, a card with the name shows. It gets the cover picture when there is a cover and the administrator has set the screen address ([The address of the kazamap screen](public-url.md)). Removing the cover later does not remove the picture from cards already posted.

## 9. What administrators decide

Under Public links in the system settings, they decide ([System settings](system-settings.md)):

- **Allow public links**: allowed by default. When off, new links cannot be made and existing links do not open
- **Role used for the check in strict mode**: in strict mode, public links cannot be made until this is chosen

Public links include the basemap URLs. Don't put API keys in basemap URLs.
