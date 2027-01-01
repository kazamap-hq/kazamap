# Backup and restore (administrators only)

> For: the people who run the kazamap server.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/backup.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Commands are for the bundled setup. Run them in `stack/`, on the host.

---

## 1. What to back up

Your data and most of what you make in kazamap (maps, layers, users, scheduled imports) are in the database. The settings, the encryption keys and some files are in Docker volumes.

| Volume | Contents | If it is lost |
|---|---|---|
| `db_store` | The bundled database: your data, and kazamap's own data | Everything above is lost |
| `config_store`, `tile_config_store` | Settings of the api and the tile-server (database connection, sign-in, mail and so on) | Setup has to be done again |
| `key_store`, `tile_key_store` | Keys that encrypt the secrets in the settings | The secrets cannot be read ([Encrypting config secrets](config-secrets.md) §6) |
| `raster_store` | Imported rasters | Raster layers show nothing |
| `tile_pmtiles_store` | PMTiles files made by kazamap | They have to be built again |
| `font_store` | Fonts added in System settings | Add them again |
| `import_reports` | Import reports (these can contain addresses) | The reports cannot be opened |

Also keep these two files from `stack/`, if you have them: `.env` and `docker-compose.override.yml`. They are not in any volume. `.env` contains secrets.

These need no backup:

- `ingest_temp`: temporary files of imports
- `tile_api_key`: the key between the api and the tile-server, when `TILE_SERVER_API_KEY` is not in `.env`. If it is lost, the tile-server creates a new one on its next start
- Redis (Valkey): people have to sign in again, and jobs that were waiting are gone. Scheduled imports are registered again from the database when the api starts
- Tiles written to S3 or another destination: they are not in the volumes. Protect them at the destination

If you use your own database, back up the database as in §4, and the other volumes as in §2.

## 2. Backing up the bundled setup

This stops kazamap, copies the volumes and starts it again. Stopping keeps the database files and the other files consistent with each other. **Copying `db_store` while the database is running gives a backup that may not start.**

`P` is the compose project name. It is `kazamap` unless you changed it with `COMPOSE_PROJECT_NAME` (`docker compose ls` shows it).

```bash
P=kazamap
B="$HOME/kazamap-backup/$(date +%Y%m%d-%H%M)"
umask 077
mkdir -p "$B/data" "$B/keys"

docker compose stop

for v in db_store config_store tile_config_store raster_store tile_pmtiles_store font_store import_reports; do
  docker run --rm --log-driver none --entrypoint tar -v "${P}_$v:/v:ro" valkey/valkey:9-alpine -C /v -czf - . > "$B/data/$v.tar.gz" || echo "FAILED: $v"
done
for v in key_store tile_key_store; do
  docker run --rm --log-driver none --entrypoint tar -v "${P}_$v:/v:ro" valkey/valkey:9-alpine -C /v -czf - . > "$B/keys/$v.tar.gz" || echo "FAILED: $v"
done
cp .env docker-compose.override.yml "$B/keys/" 2>/dev/null
git rev-parse HEAD > "$B/version.txt"

docker compose start
```

Check that no line says `FAILED`, and that the files can be read:

```bash
gzip -t "$B"/data/*.gz "$B"/keys/*.gz && ls -lh "$B"/*
```

- **Move `keys/` somewhere other than `data/`.** Together, they let anyone who gets the backup read the secrets
- Copy both off this machine. A backup on the same disk is lost with the disk
- `version.txt` records which version of kazamap the backup was taken with. You need the same version to restore (§3)
- `--log-driver none` keeps Docker from also writing the backup into the container's log, which would temporarily need several times the disk space
- Try a restore once before you need it (§3.1)

## 3. Restoring the bundled setup

**This replaces what is in the volumes now.** If the current data might still be of use, back it up first (§2).

1. Get the same version of kazamap as the backup (`git checkout` the commit in `version.txt`), and put `.env` and `docker-compose.override.yml` back in `stack/`
2. Create the containers and volumes without starting them

   ```bash
   docker compose down
   docker compose up --no-start --build
   ```

3. Put the contents back

   ```bash
   P=kazamap
   B="$HOME/kazamap-backup/20260101-0300"   # the backup to restore

   for f in "$B"/data/*.tar.gz "$B"/keys/*.tar.gz; do
     v=$(basename "$f" .tar.gz)
     gzip -t "$f" || { echo "BROKEN: $v"; continue; }
     docker run --rm -i --entrypoint sh -v "${P}_$v:/v" valkey/valkey:9-alpine -c 'find /v -mindepth 1 -delete && tar -C /v --numeric-owner -xzf -' < "$f" || echo "FAILED: $v"
   done
   ```

4. If no line says `BROKEN` or `FAILED`, start it and check the state

   ```bash
   docker compose up -d
   docker compose exec api kazamap status
   ```

Right after starting, the state can be `degraded` while the database gets ready. Wait a minute and run `kazamap status` again; it should say `ok`.

Sign in with the accounts and passwords from the time of the backup. Open a map and a table to see that the data is there.

To move to a newer version, restore with the old version first, then upgrade ([Server admin commands](server-cli.md) §7).

### 3.1 Trying a restore next to the running kazamap

With another project name and other ports, a backup can be restored without touching the running one. Copy the repository to another folder, and in its `stack/.env` set `COMPOSE_PROJECT_NAME=kazamap-restore` and ports that are not in use (`WEBUI_PORT`, `API_PORT`, `TILE_PORT`, `BUILTIN_DB_PORT`). Then follow §3 there with `P=kazamap-restore`.

**The copy has the same settings as the original**: scheduled imports run in it, and it writes to the same external destinations and sends notifications. Stop it as soon as you have checked it. `docker compose down -v` in that folder removes it, volumes included. Make sure you are in the copy's folder.

## 4. Your own database

Back up the database the way you normally do (snapshots on Amazon RDS, for example). kazamap needs nothing special, as long as the whole database is included: your schemas and kazamap's own schemas refer to each other.

With `pg_dump`:

```bash
pg_dump -h <host> -U <admin user> -Fc -f kazamap.dump <database>
```

`pg_dump` does not include roles. In a new cluster, create the same roles before you restore, or the owners and privileges are not restored. To write them out, use `pg_dumpall --globals-only` (on a managed database, add `--no-role-passwords` and set the passwords again).

```bash
createdb -h <host> -U <admin user> <database>
pg_restore -h <host> -U <admin user> -d <database> --exit-on-error kazamap.dump
```

`pg_dump` also works on the bundled database, without stopping kazamap. Use it to move the data to another version of PostgreSQL: the files in `db_store` only work with the same major version. To move from the bundled database to your own, follow [Moving to another database or Redis](moving.md) §2.

```bash
docker compose exec -T db pg_dump -U kazamap -Fc kazamap > kazamap.dump
```

Take the volumes other than `db_store` as in §2, close to the same time. If the restored database has a different address, change the connection in System settings ([System settings](system-settings.md) §2).
