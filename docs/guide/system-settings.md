# System settings (administrators only)

> For: kazamap administrators (admin). The "Customize" step of the setup screen uses the same sections, so also the person setting kazamap up.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/system-settings.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation** (the "?" next to each setting links to a section number).
> `:icon-…:` marks an icon on screen (shown as the icon in the in-app guide; the names are in `webui/src/components/guide_icons.tsx` as meaning names of `webui/src/resources/icons/index.ts`, unknown names stay as text). person = Account, db = Database, redis = Redis, auth = Auth, mail = Mail, ai = AI, error-report = ErrorReport, region = Region, app = AppSettings, tile-server = TileServer, info = Info, error-log = ErrorLog.

---

## 1. What System settings is

System settings decides **how kazamap as a whole behaves and which features it has**. Changes affect every user.

Click :icon-person: at the top right and choose "System settings" from the menu. The sections are listed on the left; the settings of the selected one open on the right.

![System settings, with App open](shots/light/system-settings.webp)

| Section | What you can do here |
|---|---|
| :icon-db: Database | See the database kazamap is connected to, and change the connection (§2) |
| :icon-redis: Redis-compatible | Change the connection to the server used for the job queue and more (§3) |
| :icon-auth: Authentication | Choose how users sign in (§4) |
| :icon-mail: Mail | Let kazamap send password reset and invitation emails (§5) |
| :icon-ai: AI | Let people use AI in the screens (§6) |
| :icon-error-report: Error reports | Let errors be sent to the kazamap developers (§7) |
| :icon-region: Countries/regions and map | Choose the countries and regions, basemaps and fonts (§8) |
| :icon-app: App | Decide the app URL, API calls from other sites, what users can do and more (§9) |
| :icon-info: Info | See the config secret encryption and the server admin account (§10) |
| :icon-error-log: Error records | See errors that happened in kazamap (§11) |

### 1.1 Saving changes

- Changing a setting **changes nothing until you save**. Sections with changes get a dot in the menu on the left
- Click "Review and save" to see the differences. After checking them, click "Save". Changes take effect at once (only Redis-compatible (§3) waits until the api is restarted)
- To drop your changes, click "Discard changes"

### 1.2 Form and YAML

Settings are saved as YAML, and you can also edit them directly in the "YAML" tab of each section. Normally use the "Form" tab (some advanced settings have no form). For details, see [Configuration reference](config-reference.md).

- Saving removes comments you wrote by hand in the YAML. The content before saving is kept as `<file name>.yaml.bak` in the config folder (CONFIG_DIR)
- Password and key fields show "Keep the saved value". Click "Change" and enter a value only when you want to change it. A `$secret` mark in the YAML tab means "keep the current value"
- If you don't want to write passwords or keys in the YAML, write them as `${KZ_ENV_…}` and they are read from the api's environment variables

The "Customize" step of the setup screen has the same sections and forms. Only there is there also a :icon-tile-server: Tile server section.

## 2. Database

You can see the database (PostgreSQL / PostGIS) kazamap is connected to. Here you can only look; nothing can be changed.

To change the password or move to another database, click "Change connection". You change it step by step, checking the new connection as you go. Data is not copied to the new database. To move to another server with your data, see [Moving to another database or Redis](moving.md).

In simple mode, "Switch to strict mode" is also shown (§2.1).

- **Encrypt config secrets**: Saves the passwords and keys written in the config files in encrypted form. Turning this on is recommended (it is always on in strict mode). Once on, it cannot be turned off from the screen. You can see the state of the encryption in "Info" (§10). For details, see [Encrypting config secrets](config-secrets.md)

### 2.1 Switching to strict mode

In strict mode, kazamap reads and writes users' data through each user's database role, so the role becomes a real boundary between users (simple mode only narrows what the screens show. [Managing users](users.md) §5.2, §8). You can switch from simple mode to strict mode here. **It is one way**: there is no screen to switch back.

1. Click "Switch to strict mode". kazamap checks the current setup first. If it cannot switch, the reason is shown (for example, the tile-server cannot be reached, or the encryption key cannot be created)
2. Enter the roles and **your own roles** (one or more, and the default). Without a role you could not use tables, maps, SQL or imports after the switch, so these are required
   - Bundled database: the roles to create (name and access). kazamap creates each role and a login role `<name>_login` with a password. If the app user is already separate from the admin user, also enter the admin user password (kazamap does not store it)
   - Existing database: the roles your DBA created and their login roles. kazamap creates no roles and grants nothing ([Installing kazamap into an existing PostgreSQL (RDS, etc.)](existing-db.md) §3.3)
3. Click "Check". This changes nothing. The confirmation screen shows what kazamap will do and what you choose there (privileges per schema, a role for users without one, the role to re-save layers with). If you change a choice, click "Check again" before switching
4. Click "Switch". While switching, other users see a "switching" screen. Running imports are waited for (if they don't finish, they are stopped only if you agreed to it)
5. The completion screen shows the passwords kazamap created (the login roles, and the new admin user password if it was changed) **only once**. kazamap itself uses the encrypted values in db.yaml, so you need them only to connect to the database directly (QGIS and so on). Tick that you saved them, then click "Reload". Also back up the encryption key ([Encrypting config secrets](config-secrets.md))

After switching:

- Choose your current role at the top of the screen
- Public links stop until you choose the role for public links (§9.5)
- Give roles to people without one, and to people who join later, in "Manage users" ([Managing users](users.md) §8)
- Layers that were not re-saved are listed on the completion screen with the reason. Fix them one by one: choose a role at the top of the screen, then use "Edit" → "Save again with the current role" in the layer's menu

Things to know:

- With the bundled database, the tile-server must use the same database. When the api knows the tile-server (`TILE_SERVER_INTERNAL_URL`, `TILE_SERVER_API_KEY`), the tile-server is switched together. Other tile-servers must be switched by writing `sql_mode` and `roles` in their own db.yaml
- If the switch fails before changing the database, the database and the mode do not change (if config secret encryption was turned on, it stays on). With the bundled database, if it fails after the database was changed, the config files go back to simple mode but the created roles remain, and the completion screen lists them. Clean them up as the admin user before trying again (for each role: `REASSIGN OWNED BY <role> TO <admin user>; DROP OWNED BY <role>; DROP ROLE <role>;`)
- To go back to simple mode, remove `sql_mode` and `roles` from db.yaml of both the api and the tile-server, and restart them. The created roles and the encryption stay

## 3. Redis-compatible

You can change the connection to the server used for the job queue and for keeping sign-in sessions (Valkey is bundled). The connection is checked before saving.

- **Connect with TLS**: Turn it on when the server requires TLS (encryption in transit on ElastiCache). Pasting a connection string that starts with `rediss://` turns it on too. The certificate is verified, so a self-signed one is not accepted. When you turn it off, enter the password again (so the saved one is not sent unencrypted by mistake)

**After saving, nothing changes until the api is restarted.** The tile-server has its own connection, which is not changed here: see [Moving to another database or Redis](moving.md) §3.

## 4. Authentication

You can choose how users sign in to kazamap.

- **Email / password**: kazamap manages the passwords. You can also set rules such as the minimum password length
- **OIDC**: Users sign in with their organization's account (Cognito, Auth0, Google, Entra ID, etc.). Register the "Values to register with your IdP" shown on screen with the service you use
- **Firebase**: Users sign in with Firebase Authentication. You can choose the buttons shown on the sign-in screen and whether anyone can create an account
- **No authentication**: kazamap does not ask anyone to sign in. Anyone who can open it can do everything, so use it only when trying kazamap on your own machine, or when sign-in is handled in front of kazamap (an internal network gateway, a reverse proxy and so on)

**A wrong setting can lock out the administrators too.** For OIDC, kazamap checks before saving that it can talk to the service, and does not save if it cannot. If you still cannot sign in, copy `auth.yaml.bak` in the config folder back to `auth.yaml`. For the steps on the server, see [When you cannot sign in](auth-recovery.md).

- **Role for new users**: Choose the role given to people who sign in for the first time with OIDC or Firebase. The roles of existing users do not change (change them in user management)

## 5. Mail

Lets kazamap send password reset and invitation emails.

- **Don't send** (default): No mail is sent. For password resets and invitations, the administrator creates a link and gives it to the person
- **Amazon SES, Google SMTP relay, other SMTP**: Choosing one shows the fields to fill in and notes

After saving, click "Send a test mail to myself" to check that mail arrives. The check before saving does not actually send mail.

- Use a sender address or domain that has been verified on the sending service. If mail lands in spam, see "Will it arrive?" in the form
- **Mail language**: Choose the language of emails sent to users who have not chosen a language

Write the recipients for notices such as failed schedules under `notify` in the YAML tab.

## 6. AI

### 6.1 Organization key

Lets people use AI assist in import and conversations with the in-app AI. The organization provides one key.

- **Don't use** (default): The AI buttons disappear. Every other feature works without AI
- **Anthropic, OpenAI, Gemini, ollama (your own server)**: Choosing one shows the model and key fields and a description of what is sent to the AI. Gemini is for conversations only and cannot be used for AI assist in import
- **Who can use it**: Choose who may use the organization's key

### 6.2 Personal keys

Lets users register their own AI keys and use them for conversations in the screens. Keys are stored encrypted in the user's browser and are never sent to the server.

With "Don't use", the registration section disappears from users' My account, and keys already registered stop working.

### 6.3 Drafts made by AI

Choose how many days to keep import and SQL drafts made by AI (7 days if empty) and the size limit of one draft (1 MB if empty). Only the person who had a draft made can open it.

## 7. Error reports

Decide whether errors that happen in kazamap can be sent to the kazamap developers. Whether sent or not, errors are recorded in kazamap and can be seen in "Error records" (§11).

- **Do not send**: Errors are only recorded
- **Users can send**: Error screens show a "Send to developers" button. A report is sent only when a user checks the content and clicks the button

SQL text, table names, data values, user names and similar are removed from what is sent. You can see what is actually sent with "Show a sample of what is sent" in the form.

## 8. Countries/regions and map

Choose the countries and regions to use, and the basemaps and fonts users can pick. Removing a country or region hides its public data, basemaps, fonts, coordinate system candidates and more (imported tables and layers stay). These settings are saved in `app.yaml` together with App (§9).

### 8.1 Regions

Choose the countries and regions kazamap uses. The public data, coordinate systems, address matching, basemaps and fonts of the chosen ones become available.

The language of the region at the top becomes the screen language for users who have not chosen a language.

More countries and regions become available when you install region packs.

### 8.2 Map (basemaps and fonts)

- **Basemaps**: Choose the basemaps users can pick. For each basemap you can also choose which screens (viewing, import, shape editing) it is used on, and the first basemap of each screen
- **Added definitions**: Add basemaps from your own tiles
- **Blank basemaps from region masters**: Basemaps with only administrative boundaries and place names. Download a ready-made one or build it in this kazamap (below). When it is ready, it appears in the list of basemaps. To keep one out of the list, clear "Show in the basemap list" (applied when you save). While one is being replaced, the previous one is used
- **Fonts**: Choose the fonts of the text on maps

**Use a ready-made one** (shown first when the region pack has one):

- **Download (about ...)**: Downloads the finished map. It takes as long as the download, and needs neither the boundary data nor a build
- **Add from files**: Adds a finished map from its two files, the description (`.json`) and the map (`.pmtiles`). Use it where kazamap cannot download by itself (closed networks): download the two files on another machine with the "Get the files" link in the dialog, and choose both. Files exported from another kazamap work too. kazamap checks that the files are not damaged, but not who made them, so use only files from someone you trust

**Build it here**: Builds the map from the boundary data on this server. It takes from tens of minutes to hours. Use it when there is no ready-made one, or when you want newer boundaries than the ready-made one has.

Where the boundary files cannot be downloaded automatically (closed networks), "Build from boundary files" lets you build from boundary files you downloaded on another machine. Instead of the files split by value, you can also add a single file with everything (for example a whole-country file, when the publisher has one). That file is read at once, so 12 GiB or more of memory for the kazamap api is recommended. With less memory, a warning appears before building, and reading may stop partway. The files split by value work with less memory.

**Export** saves the map in use as the same two files, to add to another kazamap. When you give them to someone, include the attribution shown there.

A map marked "Out of date" was made before the areas or the region pack changed. It is used as it is until you download a newer one or rebuild it. A ready-made map can also be marked when it was made before the areas changed; "Build it here" makes one with the current areas.

### 8.3 Search box: towns and blocks

Lets the map search box find places down to towns by name (kazamap imports public data and keeps it inside). For details, see the guide "Searching for a place on the map".

While a blank basemap (§8.2) is being downloaded, added or built, or the towns and blocks are being built, "Jobs" appears at the top right of the screen for administrators. It shows the progress, and the finished and failed ones until you click "Clear". "Open system settings" opens the section of the job.

### 8.4 URL of map image tiles

Shown only in System settings (not in the setup screen).

Choose what goes in the URL of the tiles that render a map as one image.

- **Unguessable ID** (default): Recommended
- **Map UID**: Easier to share inside your organization when you make a map. However, people a map is shared with can see, in the images, layers they have no permission for

Changing this changes the image URL of every map, and the old URLs stop working.

### 8.5 Fonts

Lists the fonts for the text on maps: the built-in fonts (in the kazamap image; they cannot be deleted) and the fonts you added.

- **Add from a zip**: Upload a zip of font files (pbf) to add a font, for example Chinese (Simplified / Traditional) or Korean glyphs. The zip is checked, and if it passes, the font can be picked for layer labels right away (also in map image tiles). It takes effect without saving
- **Delete**: Deletes an added font. Layers that use it may show no text until you pick another font

For the shape of the zip, how to make one and how to place fonts by hand, see the guide "Adding fonts". If the button is replaced by a note that fonts cannot be added, the font store (the `font_store` volume) is not attached to the api.

In the setup screen, you can choose zips under "Add other fonts?". They are added when setup runs; fonts that could not be added are shown on the completion screen, and you can add them again here.

## 9. App

### 9.1 App URL

Enter the URL people use to open kazamap (for example `https://map.example.com`). It is used for links in emails and as the return address for OIDC sign-in. For details, see the guide "The address of the kazamap screen (public URL)".

### 9.2 CORS

Decide whether pages on other sites can call the kazamap API. If you only use kazamap's own screens, leave it at "Same origin only" (default).

- **Allow all**: Any site can call it. Calls while signed in are not possible, though
- **Listed origins**: List the sites to allow, in the form `https://example.com`

### 9.3 Query tab

- **Who can use it**: Choose who can write SQL in the query tab
- **Who can write**: Of those, choose who can run SQL that changes data. Choose the allowed people in user management. In strict mode nobody can write

### 9.4 Exports

- **Seed and PMTiles**: Choose who can seed tiles and export PMTiles
- **Data export**: Choose who can export to Excel, CSV and geographic formats

With "Administrators and allowed people", choose the allowed people in user management.

### 9.5 Public links

Lets people share a map or layer with a link that can be viewed without signing in. When off, new links can't be made and existing links don't open.

- People viewing through a public link see the basemap too. If a basemap URL contains an API key, that key is visible, so take care
- In strict mode, only the layers the role chosen here can read appear in public links. Without a role, public links can't be made

### 9.6 API keys

Choose who can use API keys (scripts, cURL, and AI clients through the bridge): signed-in users (default), administrators only, or nobody.

- People left out can't create keys, and their existing keys stop working (requests with them get 403). The keys are not deleted: they work again when you change the setting back
- They can still see and revoke their own keys on My page
- Connecting AI clients with OAuth is a separate setting (§6, "Connections from AI clients")

### 9.7 Settings without a form

Write import (`import`), notify (`notify`), transaction (`transaction`) and other settings in the YAML tab. For what you can write, see [Configuration reference](config-reference.md).

## 10. Info

You can see states of kazamap that are not in the config files.

- **Config secrets**: See the state of the password and key encryption. If encryption is off, turn it on with "Turn on encryption". If some values are not encrypted yet, encrypt them with "Encrypt". If the key is kept in a file, switch to a new key with "Rotate the key". For details, see [Encrypting config secrets](config-secrets.md)
- **Server admin account**: See the sign-in URL, the user name, the state of two-factor authentication and when the password was last changed. To change the password or two-factor authentication, sign in with that account and change them in My account

## 11. Error records

You can see errors that happened in kazamap. The same error is grouped into one row with the number of times it happened. If sending is allowed in Error reports (§7), you can send them to the developers from here.

Reports (issues) from you are very important for making kazamap easier to use. If something troubles you, please send it.
