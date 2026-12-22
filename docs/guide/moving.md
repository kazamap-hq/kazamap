# Moving to another database or Redis (administrators only)

> For: the people who run the kazamap server.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/moving.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Commands are for the bundled setup. Run them in `stack/`, on the host, in bash or zsh.

---

## 1. What you can move

You can start with the bundled database and Valkey, and move to servers of your own (Amazon RDS, ElastiCache and so on) later. Users, layers, maps and scheduled imports stay as they are. The two moves are independent: do either one, or both, one at a time.

| Move | How | What is lost |
|---|---|---|
| The bundled database to your own PostgreSQL | Copy the data with `pg_dump`, then change the connection on the screen (§2) | Changes made after the copy was taken |
| The bundled Valkey to your own Redis or Valkey | Change the connection only (§3) | Sign-ins (everyone signs in again) and jobs that are waiting |
| The whole kazamap to another machine | Back up and restore ([Backup and restore](backup.md) §2, §3) | Changes made after the backup |

Take a backup first ([Backup and restore](backup.md) §2). Keep the bundled database until you are sure the new one works: that is also the way back (§2.7).

## 2. From the bundled database to your own

**Copy the data first, then change the connection.** If you change the connection to an empty database, kazamap starts fresh there: layers, maps and users are not copied (only you are, as an administrator).

### 2.1 Prepare the new database

- PostgreSQL of the same major version as the bundled one (17) or later, with PostGIS available
- A database name that is not used yet, and an admin user that can create roles and databases (the master user on RDS)
- The machine kazamap runs on can reach it. On AWS, allow the port in the security group

Set where to connect. `read` waits for the admin user's password (nothing is shown while you type).

```bash
H=xxx.rds.amazonaws.com   # the new server
U=postgres                # its admin user
D=kazamap                 # the database to create
read -rs PGPASSWORD; export PGPASSWORD PGSSLMODE=require
new() { docker compose exec -T -e PGPASSWORD -e PGSSLMODE db "$1" -h "$H" -U "$U" "${@:2}"; }

new psql -d postgres -c 'SELECT version()'
```

`new` runs the PostgreSQL tools in the bundled database's container against the new server, so nothing has to be installed. If the server does not use TLS, set `PGSSLMODE=disable`.

### 2.2 Create the roles

The dump does not include roles. This writes out the roles of the bundled database, their passwords (hashed) and their memberships, and lets the new admin user act as them, which the restore needs.

```bash
umask 077
docker compose exec -T db psql -U kazamap -d kazamap -At > roles.sql <<'SQL'
SELECT format('CREATE ROLE %I %s;', rolname,
         CASE WHEN rolcanlogin THEN coalesce('LOGIN PASSWORD ' || quote_literal(rolpassword), 'LOGIN') ELSE 'NOLOGIN' END)
  FROM pg_authid WHERE rolname !~ '^pg_'
UNION ALL
SELECT format('GRANT %I TO %I WITH INHERIT %s, SET %s;', r.rolname, m.rolname, a.inherit_option::text, a.set_option::text)
  FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
 WHERE m.rolname !~ '^pg_'
UNION ALL
SELECT format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;', rolname)
  FROM pg_authid WHERE rolname !~ '^pg_';
SQL
cat roles.sql
```

Look through it. Remove roles you don't want to bring, and the `CREATE ROLE` lines of roles that already exist on the new server. Then run it:

```bash
new psql -d postgres -v ON_ERROR_STOP=1 -q < roles.sql && rm roles.sql
```

No role becomes a superuser on the new server, not even `kazamap`, which is one in the bundled database.

Next, see which user kazamap connects as, and give that user a new password (letters and digits). You enter it on the screen in §2.5.

```bash
docker compose exec api grep '^user:' /var/lib/kazamap/db.yaml
docker compose exec -e PGPASSWORD -e PGSSLMODE db psql -h "$H" -U "$U" -d postgres -c '\password kazamap'   # the user shown above
```

### 2.3 Create the database

```bash
new psql -d postgres -c "CREATE DATABASE \"$D\" OWNER kazamap"
new psql -d "$D" -c 'CREATE EXTENSION postgis'
```

If your own tables or SQL use other extensions, create them here as well. This lists the ones in the bundled database (`postgis_topology`, `postgis_tiger_geocoder` and `fuzzystrmatch` come with its image; kazamap does not use them):

```bash
docker compose exec db psql -U kazamap -d kazamap -c '\dx'
```

### 2.4 Copy the data

From here until the end of §2.5, people cannot use kazamap. Stop everything except the database, so that nothing changes while you copy.

```bash
docker compose stop webui api tile
docker compose exec -T db pg_dump -U kazamap -Fc \
  -N tiger -N tiger_data -N topology --exclude-extension='*' kazamap > kazamap.dump
new pg_restore -d "$D" --exit-on-error < kazamap.dump && echo OK
```

- The extensions are left out because you created them in §2.3. With them, the restore stops if the new server has another version of PostGIS
- It has worked when `OK` is shown. If it stops with an error, fix the cause, drop the database (`new psql -d postgres -c "DROP DATABASE \"$D\""`) and start again from §2.3
- A large database takes a while. If you use the topology extension yourself, leave out `-N topology` and create `postgis_topology` in the same version

### 2.5 Change the connection

```bash
docker compose start api tile webui
```

Sign in as an administrator and do this right away: until you switch, kazamap still writes to the bundled database, and those changes do not come along.

1. Open System settings → "Database" and click "Change connection"
2. Enter the new host, port, database, user and password. For TLS, see "SSL" in [Installing kazamap into an existing PostgreSQL (RDS, etc.)](existing-db.md) §4
3. Turn on "Also change the tile-server connection" and click "Check"
4. **Check that the confirmation screen says "Same kazamap (up to date)".** If it says "Switch to an empty database" or "Switch to another kazamap", do not switch: the data is not where you pointed to, or it is not a copy of this kazamap
5. Click "Switch"

Everyone stays signed in. If you run other tile-servers, change their `db.yaml` separately.

### 2.6 Check, then stop the bundled database

```bash
docker compose exec api kazamap status
docker compose exec tile kazamap-tile status
```

Open a map and a table, and run an import. When all is well, stop the bundled database from starting: add this to `stack/docker-compose.override.yml` and run `docker compose up -d`.

```yaml
services:
  db:
    deploy:
      replicas: 0
```

- The data stays in the volume `kazamap_db_store`. Remove it with `docker volume rm` only when you no longer need the way back
- `kazamap.dump` contains all of your data. Delete it, or keep it somewhere safe
- If the admin user and the app user are separate, upgrades from now on use the new server's admin user (`--su-user`. [Server admin commands](server-cli.md) §7)
- From now on, back up the new database ([Backup and restore](backup.md) §4). The other volumes are still needed

### 2.7 Going back

If something is wrong right after the switch, put the previous connection back. What was changed after the switch stays in the new database.

```bash
docker compose up -d db
docker compose exec api sh -c 'cd /var/lib/kazamap && cp -p db.yaml.bak db.yaml'
docker compose exec tile sh -c 'cd /var/lib/kazamap-tile && cp -p db.yaml.bak db.yaml'
docker compose restart api tile
```

- If you put `replicas: 0` for `db` in `docker-compose.override.yml`, take it out first
- `db.yaml.bak` holds the settings before the last change, so this works only until the database settings are changed again

## 3. From the bundled Valkey to your own Redis

There is nothing to copy. The api registers scheduled imports again from the database when it starts. The api and the tile-server each have their own connection (`redis-app` and `redis-tile` in the bundled setup).

### 3.1 Prepare the new server

- Valkey, or Redis 6.2 or later
- **Cluster mode off.** kazamap cannot use cluster mode, so ElastiCache Serverless does not work either
- `maxmemory-policy` set to `noeviction`. On ElastiCache, make a custom parameter group: the default is `volatile-lru`, which may drop waiting jobs, and the log keeps showing `Eviction policy is volatile-lru`
- One server is enough for both: use a different database number for each (0 and 1 below)
- The machine kazamap runs on can reach it

### 3.2 Change the connection

Wait until no job is running or waiting, because they are not carried over.

```bash
docker compose exec api kazamap queue list
docker compose exec tile kazamap-tile status
```

Write the connection to `redis.yaml` of both. `read` waits for the password (the AUTH token on ElastiCache).

```bash
R=master.xxx.cache.amazonaws.com   # the new server
read -rs RP
put() {
  printf "host: '%s'\nport: 6379\npassword: '%s'\ndb: %s\ntls: true\n" "$R" "$RP" "$3" |
    docker compose exec -T "$1" sh -c "cd $2 && cp -p redis.yaml redis.yaml.before && cat > redis.yaml"
}
put api /var/lib/kazamap 0
put tile /var/lib/kazamap-tile 1
docker compose restart api tile
```

- `tls: true` is for servers that use TLS (encryption in transit on ElastiCache; an AUTH token requires it). The certificate is verified, and ElastiCache's passes as it is. Take out `tls: true` if the server does not use TLS, and the `password` line if it has no password
- You can also change the api's connection in System settings → "Redis-compatible" (turn on "Connect with TLS" for TLS), and restart the api. The tile-server's connection can only be changed in its `redis.yaml`

### 3.3 Check, then stop the bundled Valkey

```bash
docker compose exec api kazamap status
docker compose exec tile kazamap-tile status
```

Everyone has to sign in again. Sign in and check that System settings opens.

The password is now in the files as plain text. If you encrypt the secrets in the settings, click "Encrypt" in System settings → "Info", and run this for the tile-server ([Encrypting config secrets](config-secrets.md)):

```bash
docker compose exec tile kazamap-tile config rekey --resume --yes
```

Then stop the bundled ones from starting: add this to `stack/docker-compose.override.yml` and run `docker compose up -d`.

```yaml
services:
  redis-app:
    deploy:
      replicas: 0
  redis-tile:
    deploy:
      replicas: 0
```

To go back, take that out, run `docker compose up -d`, copy `redis.yaml.before` over `redis.yaml` in both containers and restart them. Delete `redis.yaml.before` when you no longer need it.
