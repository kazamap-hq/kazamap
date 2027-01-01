# First setup (administrators only)

> For: the person who installs kazamap and starts it for the first time.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/first-setup.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/setup_wizard/`. Not checked yet: becoming the first administrator with a real external IdP such as Cognito or Entra ID (§6.2).
> This page follows the path that starts with the bundled DB. To connect to an existing DB, see [Installing kazamap into an existing PostgreSQL (RDS, etc.)](existing-db.md).

---

## 1. Start kazamap

For how to install it, see `installation/README.md`. Once it is running, open the kazamap screen in your browser (by default `http://<server>:8080`).

If kazamap has not been set up yet, the "Initial setup" screen appears. Click "Start initial setup".

You can switch the screen language at the top right.

## 2. Choose how to start

The next screen shows two boxes under the heading "Zero configuration. Start right now."

- **Start with defaults** (top, marked "Recommended"): uses the database, Valkey and tile server bundled with kazamap. Users sign in with a password (§3)
- **Start from what you want to change** (bottom): opens the settings you want to change, such as using your existing PostgreSQL / PostGIS, your organization's sign-in (OIDC) or Firebase sign-in, or AI (§4)

## 3. Start with defaults

In the top box, decide the following, then click "Start with defaults".

| Item | What it is |
|---|---|
| Countries and regions | The countries and regions whose public data and regional features you use. Pre-selected from your browser's language. You can choose more than one |
| Map (basemaps and fonts) | The basemaps and the label fonts. Open it to change them |
| Error reports | Whether errors can be sent to the kazamap developers. You cannot start until you choose |
| Blank administrative map | Shown only when there is one for the chosen countries and regions. When a ready-made one exists, downloading it is selected from the start. Building it on this server instead takes from tens of minutes to hours. You can also add it later ([System settings](system-settings.md) §8.2) |
| Town and street search | Shown only when available for the chosen countries and regions. Lets the map search find towns and street addresses ([Searching for a place on the map](map-search.md)) |
| Other fonts | Adds fonts (a zip of pbf files) for the text on maps, for example for Chinese (Simplified / Traditional) or Korean glyphs. Choosing a zip starts uploading it to the server right away. You cannot click "Start with defaults" until the upload finishes ([Adding fonts](fonts.md)) |

A confirmation appears. Setup cannot be undone once it starts. Click "Run" to start (§5).

You can change what you decide here later in System settings.

## 4. Start from what you want to change

Click a row to open the "Customize settings" screen with that setting open. You can change other settings from the list on the left too.

- **Use my existing PostgreSQL / PostGIS**: the database is set to "Connect to an existing DB". Continue with [Installing kazamap into an existing PostgreSQL (RDS, etc.)](existing-db.md)
- **Use my organization's sign-in (Cognito, Auth0, Google, Entra ID, ...)** / **Use Firebase sign-in**: choose the sign-in method. This changes how the first administrator is decided (§6.2)
- **Separate the data each user can see**: the database's "Operation mode" is set to "Strict mode" (§4.1)
- **I have my own Redis-compatible server**: connects to an existing Redis-compatible server such as ElastiCache
- **Use AI (AI assist in import)**: connects Anthropic or OpenAI with the organization's key, or your own ollama
- **Choose the map (basemaps and fonts) in detail**: choose the basemaps and fonts users can pick
- **See all settings / write YAML**: opens every setting

Each setting works the same as in [System settings](system-settings.md). When you are done, click "Review" to go to the "Review settings" screen, check the changes and click "Run". To fix something, click "Back to customize".

To change the server setup (compose), such as ports, leaving out the bundled DB or Valkey, or rendering raster tiles, click "Compose your setup" in the note in the bottom box. The kazamap site opens, where you can build your `.env` and override files.

### 4.1 Start in strict mode

kazamap has two operation modes.

- **Simple mode** (default): any data kazamap's app user can see is visible to every user
- **Strict mode**: kazamap switches to a database role per user, so what each user can read or write is separated by database privileges

Choose strict mode under "Operation mode" in the database settings. With the bundled DB:

- Fill the role table with the roles setup creates. At first these are `viewer` (read) and `editor` (read, write and import). You can rename them, and add or remove rows
- For each role, setup also creates a login role (`<name>_login`) and its password. Data goes in the `data` schema (the default place for imports)
- kazamap's app user is kept separate from the admin user (you cannot turn this off)
- Config secret encryption is always on. Back up the key separately from the config

On the review screen, the SQL that setup runs is shown under the database section (passwords are hidden).

To use strict mode with an existing DB, have your DBA create the roles ([Installing kazamap into an existing PostgreSQL (RDS, etc.)](existing-db.md) §3.3).

Give people who join later their roles in user management ([Managing users](users.md) §8). Public links can be created after you choose a role for them in System settings. Both of these are also shown on the completion screen after setup runs.

If you start in simple mode, you can switch to strict mode later in System settings → Database ([System settings](system-settings.md) §2.1). There is no screen to switch back.

## 5. Run

When setup runs, the rows for the database, Redis-compatible server, authentication and so on proceed one by one.

### 5.1 Values to save

When it finishes, "Some values need to be saved" appears (the bundled DB's password, the password of the bundled DB's admin user (kazamap does not save it), the passwords of the login roles created in strict mode, and so on). **Once you close this screen, they cannot be shown again.** Save them somewhere safe, tick "I have saved the values above somewhere safe" and click "Next". If you try to close the tab before ticking it, the browser asks you to confirm.

If config secrets were encrypted, where the key is stored is shown too. Back up the key separately from the config.

If you chose the blank map or town and street search, their progress is shown too. You can move on without waiting; they continue in the background. If you added fonts, any fonts that could not be added are listed too (you can add them again under "Fonts" in System settings).

### 5.2 If it fails

The row that failed turns red and the reason is shown above. Settings changed so far are rolled back.

- **Edit settings**: goes back to the screen of the setting that failed, keeping the values you entered
- **Try again**: runs setup again with the same settings

You can also stop setup while it runs with "Cancel setup". After cancelling, you can continue with either of the two buttons above. If you were connecting to an existing DB, the schemas and roles it created are left in place; remove them in the database if you don't need them.

If the previous run is still going on the server, "The previous setup is still running on the server." appears. Wait a moment and try again.

Setup cannot run in a browser that cannot store site data, such as a private window (you are told so before it runs). This is because the browser's data is used to decide the first administrator in §6.

## 6. The first administrator

### 6.1 With password sign-in

Click "Next" and "Create administrator" appears. Enter an email address and a password (twice, to confirm) and click "Create user"; the sign-in screen opens. The person you register becomes the administrator.

**Register in the browser you used for setup.** What registration needs is stored in that browser when setup completes. If you closed or reloaded the screen before registering, open kazamap again in the same browser and click "Create administrator" on the sign-in screen. You cannot register from another browser, or after clearing this browser's data. In that case, sign in with the server admin account (§7) and create users in user management ([Managing users](users.md) §2, §5.1).

In strict mode, also choose "Roles you can use" and "Default role". At first all roles are chosen, and the default is the first role that can write to the import schema. Without a role, even an administrator cannot see any data.

Add other people from "Manage users" after signing in ([Managing users](users.md)).

### 6.2 With OIDC or Firebase

**The person who signs in in the browser used for setup becomes the administrator.**

1. When setup finishes, "Sign in in this browser" appears. Click it
2. In the same tab, click "Sign in and become the administrator" on the sign-in screen and sign in with your account

Until you are the administrator, do not close this tab or clear this browser's data (site data). If you can no longer become the administrator, run one of these on the server.

- Reissue: open the URL it prints in the browser of the person who should become the administrator

  ```bash
  docker compose exec api kazamap first-admin reissue
  ```

- Cancel: give up on choosing the first administrator this way. Sign in with the server admin account (§7) and choose the administrator with "Make administrator" in user management

  ```bash
  docker compose exec api kazamap first-admin cancel
  ```

You can see the current state with `kazamap first-admin status`.

Until the administrator is decided, no user is created when other people sign in.

In strict mode, choose the roles for the person who becomes the administrator beforehand, under "Roles for the first administrator" in the authentication settings of setup. At first all roles are chosen, and the default role is "Automatic (first role that can write to the import schema)".

## 7. The server admin account

Whatever the sign-in method, kazamap creates one **server admin account**. It is there so you can get in when the sign-in settings are wrong or the IdP is down.

- Open it by adding `/admin/login` to the end of the screen URL. You can also use "Sign in with the server admin account" at the bottom of the sign-in screen
- The username is `admin`
- The initial password is in the api log (`docker compose logs api | grep -A12 bootstrap`) and in `INITIAL_ADMIN_CREDENTIALS.txt` in the config directory (`/var/lib/kazamap` in the api container with the bundled setup). **Once you have saved it, delete the file**

After signing in, change the password and set up two-factor authentication in My account ([My account](personal-settings.md)). If you lose the password, see [When you cannot sign in](auth-recovery.md).

## 8. What to read next

- [Getting started](getting-started.md): from importing data to making and sharing a map
- [System settings](system-settings.md): change settings after setup
