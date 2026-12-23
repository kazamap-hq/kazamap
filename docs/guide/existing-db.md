# Installing kazamap into an existing PostgreSQL (RDS, etc.)

> For: the person who picks "Use an existing DB" on the setup screen (the DB administrator). If you start with the bundled DB, you don't need this page.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/existing-db.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation** — the setup screen links to sections by number (e.g. "§3.2").

---

## 1. How it works (and why)

kazamap **lives as a guest in your DB**. It is built to keep these four rules:

1. **It doesn't touch your tables or schemas**: no triggers, no changing the owner of existing schemas, no `REVOKE`. kazamap only creates its own schemas and roles
2. **The powerful user is used only during setup**: the "admin user" (e.g. the RDS master user) is used only while setting up, and **is never saved**. Day to day, kazamap runs as a less privileged "app user"
3. **kazamap's objects are owned by a dedicated role that cannot log in**: if the admin user owned the tables, the app user could not write to them or rebuild `_live` (materialized views — `REFRESH` is only allowed for the owner and cannot be `GRANT`ed). So the owner is a NOLOGIN role (`system_role`) and the app user is made a member of it
4. **The only security boundary is "what the app user is granted"**: kazamap has features where people write SQL, so the reach of kazamap is exactly **what you `GRANT` to the app user** — not kazamap's own permission settings

### What you end up with

```
 [admin user] postgres (RDS master) ...... used only during setup. Never saved
     │ setup creates
     ▼
 [owner role] kazamap_a1b2c3 (NOLOGIN) ── owns ──▶ schema kazamap_a1b2c3 (api tables)
 [owner role] kazamap_a1b2c3_tile (NOLOGIN) ── owns ──▶ schema kazamap_tile (tile-server tables)
                                             └─ owns ──▶ schema kazamap_tile_cache (map cache tables)
     ▲ member (can do whatever the owner can)
     │
 [app user] kazamap_app (LOGIN) ...... you create it first, or setup creates it. kazamap normally connects as this
     │ only what you GRANT
     ▼
 your data (tables in public, a data schema, etc.)
```

- The 6 characters in `kazamap_a1b2c3` are chosen by the setup screen (so they don't collide with another kazamap)
- The tile-server schema is `kazamap_tile` by default (a fixed name). If you install a second kazamap into the same database, the tile-server schema is shared (§6)
- Map cache tables live in their own schema, `kazamap_tile_cache` (the tile-server schema + `_cache`). Setup and upgrades create it

---

## 2. Your checklist

**Before** setup:

- [ ] **Decide the admin user** (§3.1). On RDS the master user is fine
- [ ] **Decide the app user** (§3.2). If the admin user has `CREATEROLE`, setup creates a missing app user (LOGIN only); otherwise create it first. Use letters and digits only for its password (you may use the "Generate" button on the screen and create the user with that value)
- [ ] **Check that PostGIS is available** (§3.1 — if it is not installed, the admin user must be able to install it)
- [ ] **Grant the app user only the data you want it to see** (§3.3)
- [ ] **On PostgreSQL 14 or earlier, close CREATE on public** (§3.4)
- [ ] On RDS, turn SSL on (the screen turns it on by default when it sees an RDS host name)

**After** setup:

- [ ] Write down the generated values (passwords, etc.) shown on the completion screen. **Once you close it you can never see them again**
- [ ] When you upgrade kazamap, an administrator upgrades the api and tile-server schemas with the admin user (§5.1 — this does not happen at startup)

Don't:

- Make the app user a superuser or `rds_superuser` (anyone who can write SQL would own the whole DB)
- Use the admin user as the app user too (the screen stops you)
- Use the owner role (`kazamap_xxxxxx`) for anything else, let it log in, or grant it to people (that is the same as handing out the right to drop kazamap's tables)
- Create tables by hand in kazamap's schemas, or change their owner
- Pick the same schema name as another kazamap (they would share it; only do this on purpose, at your own risk)

---

## 3. Sample SQL

The names below are examples: `gis` is the database and `kazamap_app` is the app user. **Run these with psql or similar, connected as the admin user**.

### 3.1 Admin user (used only during setup)

What the admin user needs:

| Needs | Used for | RDS master user |
|---|---|---|
| `CREATEROLE` | Create the owner role and make the app user a member (and create the app user if it doesn't exist) | Yes |
| `CREATE` on the database | Create kazamap's schemas | Yes |
| Right to install PostGIS (superuser or `rds_superuser`) | Install them if missing. **Not needed if they are already installed** | Yes |

**Pattern A (simple)**: use the RDS master user as the admin user. kazamap does not save it, so nothing remains after setup.

**Pattern B (don't hand over the master)**: create a setup-only user, and install the extensions beforehand as the master.

```sql
-- Run as the master user
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE ROLE kazamap_setup LOGIN CREATEROLE PASSWORD 'a long password here';
GRANT CREATE ON DATABASE gis TO kazamap_setup;

-- After setup, stop it from logging in (you will need it again for upgrades, so keep it dormant rather than dropping it. §5.1)
-- ALTER ROLE kazamap_setup NOLOGIN;
-- To use it again: ALTER ROLE kazamap_setup LOGIN;
```

### 3.2 App user

If the admin user has `CREATEROLE`, setup creates the app user (LOGIN only; the password is sent in a form that does not leave plain text in the server log), so you can skip this section. To create it yourself:

```sql
CREATE ROLE kazamap_app LOGIN PASSWORD 'letters and digits only';

-- Optional: if you use the feature that lets admins cancel heavy queries from the screen
GRANT pg_signal_backend TO kazamap_app;
```

- Don't give it `SUPERUSER`, `CREATEROLE` or `CREATEDB`
- Rights on kazamap's own objects come from membership in the owner role, which setup grants. **You don't need to grant them here**
- tile-server connects as the same user by default (setup passes it the same connection). **If you are not sure, keep it that way** — see below

#### If tile-server connects as its own user

tile-server reads the data for map tiles **as the user's DB role**: for each layer, api tells it the role to use (the user's `pg_role`, or the app user itself for users without one), and tile-server switches to that role (`SET ROLE`) before reading. So a separate tile-server user must be allowed to switch to **the app user and every `pg_role` you assign**:

```sql
-- PostgreSQL 16 and later: allow SET ROLE without inheriting the rights
GRANT kazamap_app TO kazamap_tile_user WITH INHERIT FALSE, SET TRUE;
GRANT analyst TO kazamap_tile_user WITH INHERIT FALSE, SET TRUE;   -- each pg_role you use
-- PostgreSQL 15 and earlier
GRANT kazamap_app TO kazamap_tile_user;
```

- Without this, making a map layer (table map, saved layer) fails with `permission_denied`
- Cache layers (query layers with few rows, the low-zoom layers of large tables) are built as a table owned by the layer's role. Give **the app user and every `pg_role`** USAGE and CREATE on **`kazamap_tile_cache` only**. **Never grant CREATE on `kazamap_tile`**: it holds tile-server's own tables. tile-server's everyday connections use `pg_catalog, pg_temp` only and don't pick up what is placed there, but migrations and anything run as the schema's owner are not covered by that (tile-server warns about the grant at startup)

```sql
GRANT USAGE, CREATE ON SCHEMA kazamap_tile_cache TO kazamap_app, analyst;   -- each pg_role you use
```
- **Don't make the tile-server user more powerful than kazamap_app** (e.g. a superuser "to be safe"). SQL in a query layer can switch back from the layer's role to tile-server's own login role, so anything that user can read can end up in public tiles

#### Optional: a render user for tile-server (simple mode only)

In simple mode tile-server runs the layer's SQL on its own connection after switching to the layer's role, and SQL in a layer (or a function in a view, an RLS policy) can switch back to tile-server's login role (`RESET ROLE`). That role owns tile-server's tables, so the code could rewrite other layers' SQL. A **render user** is a second login for tile-server that owns nothing: tile-server runs all user SQL through it, so switching back lands on a role with nothing to write. Skip this section and tile-server works as before with one user.

```sql
CREATE ROLE kazamap_render LOGIN PASSWORD 'letters and digits only';   -- LOGIN only. No other grants

-- PostgreSQL 16 and later: every pg_role you use. The app user only when tile-server connects as its own user (see the table below)
GRANT analyst TO kazamap_render WITH INHERIT FALSE, SET TRUE;
GRANT kazamap_app TO kazamap_render WITH INHERIT FALSE, SET TRUE;
-- PostgreSQL 15 and earlier
ALTER ROLE kazamap_render NOINHERIT;
GRANT analyst, kazamap_app TO kazamap_render;
```

Then add it to tile-server's `db.yaml` and restart tile-server (`host`, `port`, `database`, `ssl` and `max_connection` are optional and default to the main connection):

```yaml
render:
  user: kazamap_render
  password: 'letters and digits only'
```

- **Keep everything above as it is**: the tile-server user stays a member of the roles (it drops old cache tables as their owner), and USAGE / CREATE on `kazamap_tile_cache` stays on the app user and the `pg_role`s. Give the render user **no** rights on `kazamap_tile`, and don't grant it tile-server's user
- **What it protects depends on how tile-server connects**:

| Setup | Switching back from layer SQL reaches |
|---|---|
| tile-server connects as its own user (above) | Not tile-server's tables. The app user's rights (kazamap's users table) are still reachable through the `kazamap_app` grant |
| tile-server connects as the app user (the default) | Do **not** grant `kazamap_app` to the render user (that is granting tile-server's own user, so the render user would protect nothing; tile-server says so at startup with `[SECURITY]`). Without that grant, layers of users who have a `pg_role` reach neither tile-server's tables nor kazamap's. Layers of users without a role keep running on tile-server's own connection (they run with the app user's rights anyway, so nothing changes for them) |
| Every user has a `pg_role`, and `kazamap_app` is **not** granted to the render user | Neither tile-server's tables nor kazamap's |

- **Maps keep rendering when the render user can't be used**: layers of a role the render user can't switch to (a `pg_role` you didn't grant, the app user), layers without a `pg_role` (only when tile-server is used without api; through api every layer has a role), and everything when tile-server can't log in as the render user or `render` has no `user`, run on tile-server's own connection as before. That part is not protected, and tile-server says so with `[SECURITY]`. After fixing a grant or the password, restart tile-server. If the login at startup failed for a passing reason (the connection limit, a timeout, the host not reachable yet), tile-server retries every 30 seconds and goes back to the render user by itself once it connects
- It is used in simple mode only. In strict mode (`sql_mode: strict`) user SQL already runs on each role's own login and `render` is ignored
- tile-server checks the render user at startup: `[SECURITY]` if it can reach tile-server's user, the owner of tile-server's schema, the database owner or a privileged role, has rights on `kazamap_tile`, can't switch to a role that a layer uses, can't log in, or there are layers without a `pg_role`
- **Using tile-server without api**: layers without a `pg_role` don't go through the render user (they run on tile-server's own connection, as above). To protect a layer with the render user, give it a `pg_role` and grant that role to the render user

### 3.3 Letting it see and import data

A kazamap user who has no DB role (`pg_role`) assigned works **with exactly the app user's rights**. Start by deciding what the app user may do.

**Setup can do the minimum for you** (simple mode only): on PostgreSQL 15 and later the app user cannot create tables in public, so without a schema it can create tables in, imports and creating tables fail. When the app user is separate from the admin user, the DB form on the setup screen shows "Create the data schema "data" and grant it to the app user" (on by default). Left on, setup runs the first two lines of Example 2 below as the admin user (`CREATE SCHEMA IF NOT EXISTS data AUTHORIZATION <admin user>` and `GRANT USAGE, CREATE ON SCHEMA data TO <app user>`) and makes `data` the default place for imports and new tables (`import.default_schema` in app.yaml). If `data` already exists and is not owned by the admin user, setup stops. Clear it (`grant_data_schema: false` in YAML) to grant everything yourself. Reading your existing tables still needs the grants below.

**Example 1: read the tables in public only**

```sql
GRANT USAGE ON SCHEMA public TO kazamap_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO kazamap_app;
-- Also tables created later (one line per role that creates tables)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO kazamap_app;
```

**Example 2: a separate data schema for kazamap, with import and editing** (recommended)

```sql
CREATE SCHEMA data;
GRANT USAGE, CREATE ON SCHEMA data TO kazamap_app;   -- CREATE is needed for imports to create tables
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA data TO kazamap_app;
```

Tables created by an import are owned by the importing person's effective role (here, kazamap_app).

**Example 3: different people see different data** (assign a `pg_role` to kazamap users)

```sql
CREATE ROLE kazamap_viewer NOLOGIN;
GRANT USAGE ON SCHEMA data TO kazamap_viewer;
GRANT SELECT ON ALL TABLES IN SCHEMA data TO kazamap_viewer;

CREATE ROLE kazamap_editor NOLOGIN;
GRANT USAGE, CREATE ON SCHEMA data TO kazamap_editor;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA data TO kazamap_editor;
-- Let viewers read tables that editors import
ALTER DEFAULT PRIVILEGES FOR ROLE kazamap_editor IN SCHEMA data GRANT SELECT ON TABLES TO kazamap_viewer;

-- Let the app user switch to them (SET ROLE only works for roles it is a member of)
GRANT kazamap_viewer, kazamap_editor TO kazamap_app;
```

> On PostgreSQL 16 and later, when a non-superuser admin (a `CREATEROLE` user, including the RDS master user) runs this, `ALTER DEFAULT PRIVILEGES FOR ROLE kazamap_editor` may fail with `permission denied to change default privileges` (by default you don't inherit the rights of a role even if you created it). In that case run `GRANT kazamap_editor TO CURRENT_USER WITH INHERIT TRUE;` first.

> **Note (simple mode)**: in simple mode `pg_role` is **not a security boundary**. Closing the SQL features (query tab, query layers) does not change that: a trigger, a function inside a VIEW or an RLS policy planted on a table can switch back to the app user's rights (the tile server user's rights in the tile server) when kazamap reads or writes that table. If you really need to separate people, put **both the api and the tile server** in strict mode and create a LOGIN role per pg_role with its connection. In strict mode, everything that touches users' tables (tables, maps, SQL, imports) runs on that login connection, and it can only fall back to that role. Users whose pg_role is not in `roles` get 403. Users without a role (admins included) get 403 `role_required` for tables, maps, SQL and imports: give them roles in "Manage users" ("Change usable roles") and they pick the current one at the top of the screen. The app user and the tile server user must stay members of the pg_roles (for REFRESH and dropping cache tables). The login role must be able to SET ROLE to the pg_role (the default when created with `IN ROLE`), and the pg_role needs USAGE and CREATE on the cache schema `kazamap_tile_cache` (never CREATE on `kazamap_tile`)

```yaml
# in BOTH the api and the tile server db.yaml (the tile server is standalone, so it has its own)
sql_mode: strict
roles:
  kazamap_viewer:            # the value of users.pg_role
    user: kazamap_viewer_login   # a LOGIN role that is a member of kazamap_viewer; defaults to the pg_role name
    password: "…"
    max_connection: 10       # the tile server builds tiles in parallel, so give it more (default 2)
```

> **PostgreSQL 16 or later is recommended for strict mode.** There, the app user and the tile server user can be allowed to switch to a pg_role without holding its rights: instead of the last `GRANT` in Example 3, run `GRANT kazamap_viewer, kazamap_editor TO kazamap_app WITH INHERIT FALSE, SET TRUE;` (and the same for the tile server user if it is separate). On PostgreSQL 15 and earlier strict mode works too, but those two users always hold the rights of every pg_role, so a flaw in code that runs on their connections could reach more data.

> **Choosing strict mode at setup**: in the database form of the setup screen, pick "Strict mode" under "Operation mode" (or pick "Separate the data each user can see" on the first screen). With an existing DB, kazamap neither creates roles nor grants privileges, so have your DBA create them first: the pg_roles as in Example 3, and a LOGIN role per pg_role (for example `CREATE ROLE kazamap_viewer_login LOGIN PASSWORD '…' IN ROLE kazamap_viewer;`). Then enter each role, its login role and the password. "Test connection" connects with each login role and shows what is missing (the roles, LOGIN, the login role's membership, SET ROLE for the app user and for tile-server's user, the cache schema) with the SQL for your DBA to run. kazamap never runs it, and the review screen shows it again. The cache schema `kazamap_tile_cache` is created when tile-server initializes, so its `GRANT USAGE, CREATE` can only be run after setup (until then, once layers that use the cache exist for that role, tile-server logs a `[CONFIG]` warning at every start). Setup writes `sql_mode: strict` and `roles` into both db.yaml files, always encrypts the configuration secrets (back up the key), and gives the first administrator roles: with password sign-in under "Roles you can use" and "Default role" on the "Create administrator" screen, with OIDC or Firebase under "Roles for the first administrator" in the authentication form. A login connection's host, port and so on can only be written in YAML.

> **Switching to strict mode later** (after starting in simple mode): use "Switch to strict mode" in System settings → Database ([System settings](system-settings.md) §2.1). With an existing DB, have your DBA prepare the same things as for setup first: the pg_roles, a LOGIN role per pg_role, and the GRANTs. The tables imported in simple mode are owned by the app user, so also grant the pg_roles what they need on them (kazamap does not). The cache schema `kazamap_tile_cache` already exists, so its GRANT can be run before the switch. On the confirmation screen, the role check shows what is missing with the SQL for your DBA (kazamap never runs it). The switch writes `sql_mode: strict` and `roles` into both db.yaml files, turns on the config secret encryption, gives you the roles you chose, and re-saves layers and scheduled imports that have no role. A tile-server the api does not know is not switched: write `sql_mode: strict` and `roles` in its db.yaml. In strict mode an admin without a role also gets 403 `role_required` for tables, maps, SQL and imports (system screens such as "Manage users" and the settings still work); give roles in "Manage users" → "Change usable roles". Layers saved earlier by a user without a role are not served in strict mode: the layer list shows "Choose a role again"; pick a role at the top of the screen and use "Edit" → "Save again with the current role" in the layer's menu.

> Hide columns you don't want to show (personal data, etc.) with column-level `GRANT`s or a VIEW without those columns. Layer tiles can be read by anyone who knows the URL.

### 3.4 Closing CREATE on public (PostgreSQL 14 and earlier)

Up to PostgreSQL 14, **anyone can create objects in public** by default. A function someone placed there can end up being called from other roles' SQL (the same class of issue as CVE-2018-1058). kazamap only warns about this at startup; it does not close it for you.

```sql
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

### 3.5 Checking before setup

"Test connection" on the screen (`inspect_db`) looks at the same things.

```sql
-- Connected as the admin user
SELECT rolname, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user;
SELECT has_database_privilege(current_database(), 'CREATE') AS can_create_schema;
SELECT name, default_version, installed_version
  FROM pg_available_extensions WHERE name = 'postgis';

-- Does the app user exist, and can it log in?
SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname = 'kazamap_app';

-- Schemas anyone can CREATE in (if anything shows up, see §3.4)
SELECT nspname FROM pg_namespace
 WHERE has_schema_privilege('public', nspname, 'CREATE')
   AND nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema';
```

---

## 4. What to enter on the setup screen

| Field | What to enter (example) |
|---|---|
| Connection string | `postgres://postgres:<master password>@xxx.rds.amazonaws.com:5432/gis?sslmode=require` (the user and password go into the admin user fields) |
| Admin user | `postgres` (`kazamap_setup` for pattern B) |
| SSL | Turned on automatically for an RDS host, with "Do not verify the certificate" checked (encryption only). To verify, uncheck it and paste your region's RDS CA bundle (`https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem`) into "CA certificate (PEM)" (only the regional bundle; the global one is too large to save). For an RDS Proxy endpoint, leave the CA empty: its certificate is issued by Amazon Trust Services, which Node already trusts |
| App user | `kazamap_app` and its password (§3.2) |
| Schema | Keep the default (`kazamap_<6 chars>`). To reuse a kazamap you installed before, pick it from the candidates |
| `system_role` (advanced) | Leave empty (it becomes the same name as the schema) |
| Operation mode | "Simple mode (default)". To separate the data each user can see, "Strict mode" and the roles your DBA created (§3.3) |

---

## 5. After installing

### 5.1 Upgrading

When the admin user and the app user are separate, a new kazamap image **does not upgrade the DB at startup** (upgrading as the app user would scatter the owners of newly created tables). While the DB is out of date, the screen says "the database version is out of date" and shows the command to upgrade. **An administrator upgrades api and tile-server once each, as the admin user**.

1. Let the admin user log in (if you made it dormant in pattern B. §3.1)

   ```sql
   ALTER ROLE kazamap_setup LOGIN;
   ```

2. In the directory with kazamap's compose file, upgrade api and tile-server (the service names are `api` and `tile`)

   ```bash
   docker compose run --rm api node migrate.js --su-user kazamap_setup
   docker compose run --rm tile node migrate.js --su-user kazamap_setup
   ```

   - If you pass no password, **you are asked for it on the spot** (what you type is not shown). This is the safest way
   - Ignore the **first few lines** of output (`checking migrate...`, the note that migrate is not run at startup, and the line with the database's and the image's versions): that is the container's startup check. The upgrade output follows
   - A last line starting with `[Migrate]` that shows the version before → after (for example `0.0.5 → 0.0.9`) and `ok` means it is done. api and tile-server **don't need a restart** (within 10–20 seconds they notice the version matches, the 503 screen goes away, and background work — scheduled imports, async layer builds, etc. — starts)
   - If it is already up to date, it just says there are no migrations to apply. Running it again is harmless
   - If several kazamap installations share the tile-server schema in the same database (§6), upgrade tile **once, from any one of them**

3. Make the admin user dormant again (pattern B)

   ```sql
   ALTER ROLE kazamap_setup NOLOGIN;
   ```

**Ways to pass the password** (checked in this order):

| Way | Example | Note |
|---|---|---|
| Argument | `--su-password '…'` | Stays in shell history and the process list. Clear the history afterwards |
| Environment variable | `docker compose run --rm -e PGPASSWORD api node migrate.js --su-user …` (passes your local `PGPASSWORD`) | Same as above |
| `.pgpass` | below | Best if you upgrade often |
| Prompt | pass nothing | Not possible without a terminal (CI, etc.): stops with `SU_PASSWORD_NOT_FOUND` |

`.pgpass` has one line per entry: `host:port:database:user:password` (`*` matches anything). Use the same host and port as `db.yaml` (the names as seen from the container). **Permissions must be 0600** (it is ignored if group or others can read it). The container runs as root, so mount it at `/root/.pgpass`.

```bash
printf '%s\n' 'xxx.rds.amazonaws.com:5432:gis:kazamap_setup:your password' > ~/.pgpass-kazamap
chmod 600 ~/.pgpass-kazamap
docker compose run --rm -v ~/.pgpass-kazamap:/root/.pgpass:ro api node migrate.js --su-user kazamap_setup
```

**If the upgrade stops** (the `[Migrate]` failure line shows one of the codes below. The migration has been rolled back, so fix the cause and run it again):

| Code | Cause | Fix |
|---|---|---|
| `SU_PASSWORD_NOT_FOUND` | No password was passed and there is no terminal | Check that you didn't add `-T` to `docker compose run`. Use `.pgpass` |
| `connect_failed` | Wrong password, the admin user can't log in (still NOLOGIN), or the `.pgpass` line doesn't match the host/port | Check step 1 and `.pgpass` |
| `SU_USER_IS_APP_USER` | You passed the app user to `--su-user` | Pass the admin user |
| `db_owner_role_cannot_set` | The admin user can't `SET ROLE` to the owner role (you are upgrading with a different user than the one used for setup) | As the master user: `GRANT kazamap_a1b2c3 TO kazamap_setup WITH SET TRUE;` (omit `WITH SET TRUE` on PostgreSQL 15 and earlier). Grant it only to the admin user that upgrades (never to people or other roles. §2). kazamap never grants this itself |
| `db_schema_owner_mismatch` | kazamap's schema is not owned by `system_role` in `db.yaml` | Did someone change the schema owner by hand? (§2, "Don't") |
| `db_version_too_new` | The image is older than the DB (you rolled the image back) | Run it with the newer image |
| `statement timeout` | The data is large and it timed out | Temporarily raise `statement_timeout_sec` in `db.yaml` and run it again |

- Extensions (PostGIS) are only added if missing; **they are not upgraded** (upgrading PostGIS is the DBA's call — on RDS it goes together with the engine version)
- With the bundled DB, or when the admin user and the app user are the same, the DB is upgraded automatically at startup as before. Nothing to do

### 5.2 Other

- **Tables edited outside kazamap** (in QGIS, psql, another app): the map on the data screen reads the table directly, so the change shows up at once. Saved layers keep their tiles in a cache table, and kazamap puts no triggers on your tables, so it cannot notice the change and the layer keeps showing the old shapes. Layer menu (⋮) → **Update structure** rebuilds the layer and its tile cache; on the map list, the map's ⋮ → **Update structure** does it for every layer of that map you can change. Only the layer's owner and admins can run it
- **Uninstalling**: kazamap never removes itself. The DB administrator removes it

```sql
-- Drops everything inside. Double-check the names first
DROP SCHEMA kazamap_a1b2c3 CASCADE;
DROP SCHEMA kazamap_tile CASCADE;       -- only if no other kazamap shares the tile-server schema
DROP SCHEMA kazamap_tile_cache CASCADE; -- same as above
DROP ROLE kazamap_a1b2c3;
DROP ROLE kazamap_a1b2c3_tile;          -- same as above
-- If you don't need the app user either (it can't be dropped while it still has grants; use DROP OWNED BY first)
-- DROP OWNED BY kazamap_app; DROP ROLE kazamap_app;
```

> `DROP OWNED BY kazamap_app` **also drops what kazamap_app owns (imported tables, etc.)**. To keep the data, run `REASSIGN OWNED BY kazamap_app TO <new owner>` first.

### 5.3 If an earlier version installed kazamap into public

kazamap's schema (`system_schema`) can no longer be `public` (2026-10: other users may be able to place functions in public, and they could replace the functions used by kazamap's SQL). Setup refuses it, but an installation made earlier in `public` keeps running. Move it to another schema as below (there is no command for this). Keep the table name prefix (`system_prefix`; `kazamap_` by default for public).

1. Stop the api and tile-server
2. Check what will be moved (it is picked by the prefix, so **look for names that are not kazamap's**)

```sql
SET search_path = pg_catalog, pg_temp;
SELECT c.relname AS name, c.relkind AS kind
  FROM pg_catalog.pg_class c
 WHERE c.relnamespace = 'public'::regnamespace::oid AND c.relkind IN ('r', 'p', 'v', 'm')
   AND pg_catalog.starts_with(c.relname::text, 'kazamap_')
UNION ALL
SELECT p.oid::regprocedure::text, 'f'
  FROM pg_catalog.pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace::oid AND pg_catalog.starts_with(p.proname::text, 'kazamap_')
ORDER BY 2, 1;
```

3. Move them as the admin user (a superuser, or the owner of kazamap's tables). Add names that are not kazamap's to `skip`. The new schema's owner is the current owner of kazamap's tables (the app user)
   - Both SQL blocks first set `search_path` to `pg_catalog, pg_temp`: the database being moved is one where others may have been able to create functions in `public`, and with the default search_path (`"$user", public`) a function placed there could run with the admin user's privileges. Functions are also written with `pg_catalog.`
   - On RDS there is no superuser. The master user must be a member of the owner of kazamap's tables (the app user) for `CREATE SCHEMA … AUTHORIZATION` and `ALTER … SET SCHEMA` to succeed

```sql
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
CREATE SCHEMA kazamap_a1b2c3 AUTHORIZATION kazamap_app;
DO $$
DECLARE
    src    text := 'public';
    dst    text := 'kazamap_a1b2c3';
    prefix text := 'kazamap_';
    skip   text[] := ARRAY[]::text[];   -- names that are not kazamap's (e.g. ARRAY['kazamap_mydata'])
    r      record;
BEGIN
    FOR r IN SELECT c.relname, c.relkind FROM pg_catalog.pg_class c
              WHERE c.relnamespace = src::regnamespace::oid AND c.relkind IN ('r', 'p', 'v', 'm')
                AND pg_catalog.starts_with(c.relname::text, prefix) AND c.relname <> ALL (skip) AND NOT c.relispartition
    LOOP
        EXECUTE pg_catalog.format('ALTER %s %I.%I SET SCHEMA %I',
            CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
            src, r.relname, dst);
    END LOOP;
    FOR r IN SELECT p.oid FROM pg_catalog.pg_proc p
              WHERE p.pronamespace = src::regnamespace::oid AND pg_catalog.starts_with(p.proname::text, prefix) AND p.proname <> ALL (skip)
    LOOP
        EXECUTE pg_catalog.format('ALTER FUNCTION %s SET SCHEMA %I', r.oid::regprocedure, dst);
    END LOOP;
END $$;
COMMIT;
```

4. Set `system_schema` in the api's `db.yaml` to the new schema (e.g. `kazamap_a1b2c3`). Leave `system_prefix` as it is
5. Start the api and tile-server

- Indexes, sequences (`BIGSERIAL`), triggers and column defaults move with their tables. kazamap's function bodies don't name the schema, so they keep working (checked on PG17)
- tile-server's default schema is `kazamap_tile`, never public. If you set `TILE_SERVER_SYSTEM_SCHEMA=public`, its tables have no prefix, so the SQL above doesn't pick them up: `ALTER … SET SCHEMA` `map_configs`, `materialized_queries`, `pmtiles_exports`, `db_versions`, the function `gen_uid()` and the tables starting with `cache_` by name, and change `system_schema` in tile-server's `db.yaml`
- At startup, a `[SECURITY]` warning is logged if anyone other than the owner or a superuser can CREATE in kazamap's schema (any schema, not just public). Close it with `REVOKE CREATE ON SCHEMA <schema> FROM <role>`

---

## 6. Two kazamap installations in the same database

- The api schemas and owner roles are separate (different 6 characters)
- The tile-server schema `kazamap_tile` is **shared** (the second one reuses the existing owner role and makes its own app user a member). Keep their versions in step
- If you don't want to share it, set a different `TILE_SERVER_SYSTEM_SCHEMA` per stack
- Roles are shared across the whole cluster (the RDS instance). **The same role name in another database shares the owner**, so don't reuse names when you write `system_role` by hand

---

## 7. Common errors and fixes

| Code on the screen | Usual cause | Fix |
|---|---|---|
| `DB_CONNECT_ERROR` | The app user doesn't exist, wrong password, SSL | Did you create it (§3.2)? On RDS, turn SSL on |
| `DB_USER_CANNOT_CREATE` | The app user doesn't exist and the admin user has no `CREATEROLE`, so it can't be created | Create it first (§3.2), or use an admin user with `CREATEROLE` (§3.1) |
| `permission_denied` when showing a table on the map or saving a layer (right after setup, for everyone) | tile-server connects as its own user and can't `SET ROLE` to the app user / the `pg_role` | Grant the roles to the tile-server user (§3.2 "If tile-server connects as its own user"), or connect tile-server as the app user. At startup tile-server logs `[CONFIG] tile-server's DB user … cannot SET ROLE to DB role(s) used by layers` with the roles that are missing |
| `TILE_SERVER_DB_USER_MISSING` | tile-server uses a separate DB and the app user doesn't exist there (tile-server never creates users) | Create it in that DB as in §3.2 |
| `DB_SU_CONNECT_ERROR` | Wrong admin password, security group | Check the connection string and the network |
| `db_system_schema_public` | The schema is `public` | Use something other than `public` (the default is fine). For an earlier installation in public, see §5.3 |
| `db_system_schema_reserved` | The schema is `$user`, starts with `pg_`, or is `information_schema` | Use another name (search_path treats these specially; the default is fine) |
| `DB_SYSTEM_SCHEMA_CONFLICT` | On the same DB, the api's schema has the same name as the tile-server's schema or its cache table schema (`<tile schema>_cache`) | Use different names (the defaults are fine) |
| `db_owner_role_needs_separate_user` | `system_role` is set although the admin user and the app user are the same | Clear `system_role` (without separate users there is no owner role; making that shape anyway would leave no way to upgrade) |
| `db_owner_role_not_allowed` | `system_role` names a role that can log in, has special attributes, is a member of other roles, or owns or has been granted anything outside kazamap's schemas | Clear `system_role` (a new one is created) |
| `db_schema_owner_mismatch` | The chosen schema already exists with a different owner | Use another schema name, or set `system_role` to that schema's owner |
| `db_owner_role_error` | The admin user lacks `CREATEROLE` or `CREATE` on the database / PostGIS is missing and can't be installed | Check the table in §3.1 |
| `db_strict_roles_required` | Strict mode without any role login connection (`roles`). When tile-server uses another DB, that DB needs its own `roles` too | Enter at least one role and its login role (§3.3). Write `roles` for tile-server's other DB in tile-server's settings (YAML) |
| `db_roles_need_strict` | `roles` is written in simple mode | Set `sql_mode: strict`, or remove `roles` |
| `db_role_connect_error` | A role's login connection fails (the login role doesn't exist, has no LOGIN, wrong password) | "Test connection" shows which role. The api log names it too. Fix as in §3.3 |
| `TILE_SQL_MODE_MISMATCH` | tile-server was already set up in the other mode (simple / strict), or `sql_mode` written for tile-server differs from the api's | Write the same `sql_mode` and `roles` in tile-server's db.yaml, or remove tile-server's db.yaml and retry |
| `migrate_error` | It failed part way | Check the server log. The schemas and roles that were created are kept (kazamap doesn't remove them), so fix the cause and retry |
