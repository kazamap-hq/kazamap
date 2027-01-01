# Server admin commands (administrators only)

> For: the people who run the kazamap server (who can run commands with docker compose or on ECS).
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/server-cli.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `api/src/cli.ts`. Commands are for the bundled setup (`stack/`).
> Not run yet: the commands are checked by the api's golden tests, but only `status`, `queue list` and `redis info` have been run on a running server (not the commands that delete, `balus`, or going through the api with a real API key).

---

## 1. Running the commands

The kazamap api container has a `kazamap` command for managing the server. Run it inside the running api container.

```bash
docker compose exec api kazamap status
```

- When the api is stopped, run it with `docker compose run --rm api kazamap …`
- The output is in English
- Commands that change or delete something first show what they will do and wait until you type `yes`. With `--yes` they run without asking (scripts need `--yes`)
- Each operation is recorded as one `[CLI_AUDIT]` line in the output (passwords and keys are not printed)
- `kazamap --help` lists the commands

For the tile-server side (the rebuild, prefetch and seed queues, restarts), use `kazamap-tile` in the tile-server container ([Running tile-server for several databases](tile-server-multi-db.md) §7).

## 2. Checking the status

```bash
docker compose exec api kazamap status
```

This checks the database, Redis, mail (if set up), the api's queues and tile-server once, and prints a table. The exit code is 0 when all is well and 1 when something is not. Monitoring scripts can use it too. `--json` prints JSON.

The running api also makes the same checks every 30 seconds. You can see the result in two places.

| URL | Who can see it | What it shows |
|---|---|---|
| `/api/healthz` | Anyone | Whether it is alive, and the overall status (`ok`, `degraded`, `down`) only. It returns 200 even when the database is down |
| `/api/healthz?detail=1` | Requests with the monitoring token | The result for each service and the queue counts (tile-server's status is included) |

Write the monitoring token in `status.token` in `app.yaml` (the YAML tab of System settings; 16 characters or more, or `${KZ_ENV_…}`. [Configuration reference](config-reference.md) §2). Send it as `Authorization: Bearer <token>`.

```bash
curl -H "Authorization: Bearer <token>" https://map.example.com/api/healthz?detail=1
```

When the status changes, the api writes one `[STATUS]` line to its log.

## 3. Looking at and cleaning the queues

The api has four queues: `ingest` (imports), `data_export` (data exports), `generated_basemap` (building, downloading and adding blank basemaps) and `geocode_places` (building the place and address data for map search).

```bash
# Counts
docker compose exec api kazamap queue list
# Jobs (failed ones only, up to 20)
docker compose exec api kazamap queue list ingest --state failed --limit 20
# Retry the failed jobs (give a job id to retry only that one)
docker compose exec api kazamap queue retry ingest
# Delete the failed jobs
docker compose exec api kazamap queue clean ingest --failed
```

`clean` can delete `--failed`, `--completed`, `--waiting` (waiting and delayed), `--all` (everything except running jobs) and `--active` (running jobs).

- Repeating jobs (the import cleanup, the next run of a schedule) are not deleted
- Running jobs are deleted only with `--active`. For imports and data exports, the command first sends the same signal as Cancel on the screen and then deletes them, so the work stops too. Other jobs keep running to the end; only the record of their finish is lost

## 4. Looking at Redis, and signing everyone out

```bash
docker compose exec api kazamap redis info
```

Shows whether Redis can be reached, its version, the memory used and the number of keys (per key prefix). Values are not read.

```bash
docker compose exec api kazamap redis flush --sessions
```

Deletes every sign-in session. Everyone is signed out (you too). Other keys are not touched.

## 5. Running from outside the api container

To run `status`, `queue` or `redis` from a place that cannot reach Redis directly, such as an ECS bastion, go through the api. Prepare an administrator's API key ([My account](personal-settings.md) §6; the server admin account cannot have API keys, so create it as an administrator user) and pass it in environment variables.

```bash
export KAZAMAP_API_URL=https://map.example.com/api
export KAZAMAP_API_KEY=kz_...
kazamap queue list
```

- The command first tries Redis directly, and goes through the api if Redis cannot be reached. It prints one line saying which it used. How long it waits for Redis is `KAZAMAP_REDIS_PROBE_SEC` (default 3 seconds)
- `--api-url` and `--api-key` work too, but the key stays in the shell history
- Use an https URL (with http the key travels in plain text)
- This key can delete queues and sign everyone out. Revoke it when you are done

## 6. Passwords and the first administrator

| To | Command | See |
|---|---|---|
| Make a new password for the server admin account | `kazamap local-admin reset-password` | [When you cannot sign in](auth-recovery.md) §3 |
| Give a password reset link to someone who signs in with a password | `kazamap user reset-password <email>` | [When you cannot sign in](auth-recovery.md) §4 |
| Issue the first administrator's sign-up link again | `kazamap first-admin reissue` | [First setup](first-setup.md) §6.2 |

## 7. Upgrading

```bash
docker compose exec api kazamap migrate --su-user <admin user>
```

This is the same as `node migrate.js`. Use it in a setup where the admin user and the everyday user are separate ([Installing kazamap into an existing PostgreSQL](existing-db.md) §5.1).

## 8. Removing kazamap (bundled setup only)

This removes a kazamap that runs on the bundled database and Redis, all of it. What is removed cannot be brought back. Back up anything you need first ([Backup and restore](backup.md)).

It does not run on an existing database (one you prepared yourself); it stops without changing anything.

Removing takes two steps.

1. Run `kazamap balus` inside the api container

   ```bash
   docker compose exec api kazamap balus
   ```

   It shows what will be removed (the number of tables in each kazamap schema, Redis, the config files, the volumes removed in step 2, and the output destinations that stay), then asks you to type the name of kazamap's system schema. When you type the name, it pauses the api's queues and removes kazamap's schemas (api, tiles and the tile cache), Redis and the api's config. In a script, add `--confirm <system schema name>`

2. On the host, stop everything together with the volumes

   ```bash
   docker compose down -v
   ```

   The imported data (the bundled database's volume), rasters and tile-server's config are removed here

- If you start again after step 1 only, you are back at first setup, but the database roles, data in other schemas, tile-server's config and the volumes remain. For a clean slate, run step 2 as well. If you do start again after step 1 only, enter the password of the bundled database's admin user that you saved at the first setup ([First setup](first-setup.md) §5.1) on the setup screen (the initial value no longer connects)
- Views and other objects you built on top of kazamap's tables are removed with them
- Tiles and PMTiles written to external destinations (S3, a directory) are not removed. Delete them at the destination if you don't need them
- If the database user in the connection is not a superuser, add `--su-user <admin user>` (as with upgrading, the password is asked for on the spot)
