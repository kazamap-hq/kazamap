# Running tile-server for several databases (`servers.yaml`, ECS)

> For: the person who runs one kazamap tile-server (or a group of ECS tasks) for **several PostgreSQL databases**, and who may be moving off another tile server onto it. If tile-server only serves the one database kazamap set up (`db.yaml`), you don't need this page.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/tile-server-multi-db.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> **Tenants with `auth: none` and the ECS layout are a security decision — have a person review them before production**

---

## 1. What you get

- **Tenants**: each database is a *tenant*, named in `CONFIG_DIR/servers.yaml`. The name is public — it appears in the URL
- **Separate per tenant**: the DB connection pools, the tile and layer caches (Redis keys, LocalFS paths), the jobs, the periodic tasks, the DB version check and the authentication. A slow or broken database makes **only its own tenant** slow or return 503
- **Shared by all tenants**: one Redis (redis-tile), the queues, the cache size limits, the export destinations (`destinations.yaml`)
- **The existing single-DB setup keeps working**: `db.yaml` is the tenant `default`, served on the old URLs without a prefix (v0). A process can run with `db.yaml` only, `servers.yaml` only, or both

| | URL | Key |
|---|---|---|
| Tiles | `GET /v1/<tenant>/tiles/<layer_id>/<z>/<x>/<y>.pbf` (also `/pmtiles/…`, `/cogs/…`) | none |
| Management | `/v1/<tenant>/layers…`, `/v1/<tenant>/destinations`, … (the same API as v0) | the tenant's `auth` (§4.2) |
| Status | `GET /healthz`, `GET /status`, `GET /v1/<tenant>/status` | §7.1 |
| Versions | `GET /versions` | none |
| The `default` tenant | the old URLs, unchanged | as before (`TILE_SERVER_API_KEY`) |

An unknown tenant gets 404 (`TENANT_GATEWAY` / `tenant_not_found`); a tenant whose entry in `servers.yaml` is wrong gets 503 (`invalid_config`; the reason is only in the startup log).

---

## 2. Plan the layout

### 2.1 One process, or serve + all

| Size | Layout |
|---|---|
| Small (one host, internal use) | one tile-server (`TILE_SERVER_MODE=all`, the default), as with compose today |
| ECS / several tasks | **serve** tasks (`TILE_SERVER_MODE=serve`, tiles only) behind the load balancer, auto-scaled, and **one or two all tasks** (management, workers, migrate) on the inside only |

- A `serve` task has **no** management routes (`/v1/<tenant>/layers` etc. are 404 for every tenant, `auth: none` too). Put only `serve` tasks where the outside can reach them
- `all` tasks take user SQL (`POST /layers`). With an `auth: none` tenant **anyone who reaches an `all` task can run SQL on that database**. Keep `all` on the inside (reachable only from the client apps and api)
- For public maps, first consider serving seeded PMTiles / tiles from S3 / a CDN (tile-server is not exposed at all). If tiles must be dynamic, put `serve` behind the CDN and limit request rates there — tile-server does not limit them

### 2.2 Count the database connections

Each tenant has its own pools, in every task:

```
connections to one database ≈ tasks × (max_connection + render pool + roles pools + seed / refresh pools)
```

- `max_connection` is `pool_options.max_connection` of that tenant (the render user's pool has the same size unless `render.max_connection` is set)
- Use the **maximum** task count of auto-scaling, and add the extra tasks of a rolling deployment (`maximumPercent=200` doubles them for a while)
- Compare with the database's `max_connections`, leaving room for everything else that connects
- RDS Proxy is not recommended: tile-server uses `SET ROLE` / `SET LOCAL`, which pin the connections

### 2.3 Who must not reach what

- `all` tasks: only the client apps and api (security group / internal load balancer)
- redis-tile: tile-server tasks only, with a password. **Anyone who can write to redis-tile can run reload / restart and queue jobs**
- The databases: tile-server tasks (and your own admin hosts) only

---

## 3. Prepare each database

Do this once per database, as the database administrator.

### 3.1 Users and the owner role

- **A connection user** (LOGIN) for tile-server. Use a different user per tenant — tenants on the same cluster that share a user can change each other's password through user SQL
- **An owner role** (NOLOGIN) for tile-server's schemas — recommended. Write it as `system_role` in the tenant's `db`; then `kazamap-tile tenant setup` creates it as the admin user, creates the schemas owned by it and makes the connection user a member. Without `system_role`, setup runs as the connection user, which then needs `CREATE` on the database
- The SQL for these is in [existing-db.md](existing-db.md) §3.2 ("If tile-server connects as its own user")
- With `system_role`, `kazamap-tile tenant setup` also creates the connection user (and the render user, §3.2) if it doesn't exist yet, with the password written in `servers.yaml` (LOGIN only; sent as a SCRAM verifier, not in plain text), and grants them `CONNECT` on the database. A user that already exists gets LOGIN and the password in `servers.yaml` again (a role created by hand with `CREATE ROLE` is NOLOGIN by default); its other attributes are not changed. If the connection user is a privileged role (superuser, `CREATEROLE`, `BYPASSRLS`, `REPLICATION`), `tenant setup` stops without changing it. It also stops if another tenant on the same cluster uses the same user with a different password (`config check` shows this too). You can still create the users yourself
- The schemas tile-server creates: `<system_schema>` and `<system_schema>_cache`. It does not touch your own schemas, and nothing of another tile server (old schemas, materialized views) is removed

### 3.2 The render user (strongly recommended with `auth: none`)

A render user is a second LOGIN that owns nothing; tile-server runs all user SQL through it, so the SQL can't rewrite tile-server's tables or other layers. The SQL and the rules are in [existing-db.md](existing-db.md) §3.2 ("Optional: a render user for tile-server"). Write it as `db.render` in `servers.yaml` (§4).

- Without a render user, an `auth: none` tenant runs anyone's SQL as tile-server's own user (startup log `[SECURITY]`)
- With `role_mode: ignore` (§4.2), the render user also needs to create cache tables:

```sql
GRANT USAGE, CREATE ON SCHEMA kazamap_tile_cache TO kazamap_render;
GRANT kazamap_render TO kazamap_tile WITH INHERIT FALSE, SET TRUE;  -- PostgreSQL 16+ ; on 15 and earlier: GRANT kazamap_render TO kazamap_tile;
```

  (`kazamap_tile_cache` = `<system_schema>_cache`, `kazamap_tile` = the connection user.) Without these, tile-server says `[CONFIG]` at startup.
- What the render user can `SELECT` is what **every** layer of that tenant can read
- With `system_role`, `kazamap-tile tenant setup` runs the SQL above for you, and grants `SELECT` (and `USAGE` on their schemas) on the relations listed in the tenant's `render_select` (§4.2). Views or tables you drop and recreate lose their grants: run `kazamap-tile tenant grant <name> --su-user <admin user>` to apply them again. Both only add grants; to take one away, remove it from `render_select` and `REVOKE` it yourself. A `security_invoker` view in the list is reported, because the render user also needs `SELECT` on the tables it reads

### 3.3 TLS to the database

- `ssl: true` verifies the server certificate with Node's built-in CAs. For RDS, pass the RDS CA: in `servers.yaml`, `ssl: { ca: "${KZ_ENV_RDS_CA}" }` with the PEM in that environment variable; for `default` (`DATABASE_URL`), the PEM in `DATABASE_SSL_CA`
- Don't turn verification off (`rejectUnauthorized: false`): it encrypts but doesn't stop someone pretending to be the database
- A CA certificate and a server name are not secrets, so you can also write them in the tenant's block directly. Then changing them is only an edit and a `reload` (an environment variable needs a new deployment on ECS). `tenant move` (§7.6) writes them this way:

```yaml
    ssl:
      servername: ip-172-31-17-11.ap-northeast-1.compute.internal   # only when you connect by IP address and the certificate names a host
      ca: |
        -----BEGIN CERTIFICATE-----
        …
        -----END CERTIFICATE-----
```

  One block with a PEM is about 2 KB, and a Standard SSM parameter holds 4 KB. If the tenants in one parameter no longer fit, `tenant move` stops without writing; split them into several parameters (§4.3)

---

## 4. Write `servers.yaml`

### 4.1 Example

```yaml
# CONFIG_DIR/servers.yaml (the full commented example: tile-server/servers.yaml.example)
city-a:                      # tenant name: ^[a-z0-9][a-z0-9_-]{0,39}$  ("default" is reserved for db.yaml)
  db:                        # the same shape as db.yaml
    host: db-a.internal
    port: 5432
    user: kazamap_tile
    password: "${KZ_ENV_CITY_A_DB_PASSWORD}"
    database: gis
    ssl: { ca: "${KZ_ENV_RDS_CA}" }
    system_schema: kazamap_tile
    system_role: kazamap_tile_owner     # optional, recommended (§3.1)
    pool_options: { max_connection: 10, connection_timeout_sec: 10 }
    render: { user: kazamap_render, password: "${KZ_ENV_CITY_A_RENDER_PASSWORD}" }
  auth: none
  role_mode: ignore
  render_select: [gis.parks, gis.trees_live]   # optional (§3.2)
city-b:
  db: { host: db-b.internal, user: kazamap_tile, password: "${KZ_ENV_CITY_B_DB_PASSWORD}", database: gis, system_schema: kazamap_tile }
  auth: key
  api_key_sha256: "<sha-256 of the key, hex>"
```

### 4.2 The keys

| Key | Values | Notes |
|---|---|---|
| `db` | as `db.yaml` | Never write `su_user` / `su_password` (the admin user is given only when running the CLI). Two tenants (or a tenant and `db.yaml`) with the same `(host, port, database, system_schema)` are an error — none of them start |
| `auth` | `key` (default) / `none` | `key`: management needs the tenant's key or the admin key (`TILE_SERVER_API_KEY`). `none`: management without any key (§2.1). Tiles never need a key |
| `api_key_sha256` | hex | With `auth: key`. Only the hash: `printf '%s' '<key>' \| sha256sum`. `kazamap-tile tenant add` makes a key and writes its hash for you |
| `role_mode` | `switch` (default) / `ignore` | `ignore`: don't use the layer's `pg_role`; run user SQL as the render user (or the connection user). This is how many older tile servers work. Not allowed together with strict mode (`sql_mode: strict`) |
| `render_select` | list of `<schema>.<name>` | Relations the render user may `SELECT`, granted by `tenant setup` / `tenant grant` as the admin user (§3.2). Needs `db.render`. Startup and `reload` don't read it (they never change grants) |

- **Secrets**: write `${KZ_ENV_…}` and pass the value as that environment variable (only names starting with `KZ_ENV_` are expanded; a missing variable makes that tenant fail). On ECS the variables come from the task definition's `secrets` (§6.2). Do not copy an encrypted value (`enc:v1:…`) from `db.yaml`: it is bound to its file and path (including the tenant name), so it does not decrypt in `servers.yaml` and the tenant gets no password
- **One wrong tenant doesn't stop the others** at startup: it gets 503 and the reason is logged. `reload` is stricter: any error and nothing changes (§7.2)
- tile-server reads the file at startup and on `reload` only. It doesn't watch it

### 4.3 Where the file comes from

- **A file** in `CONFIG_DIR` (compose, one host). Mode 0600
- **SSM Parameter Store** (ECS; recommended): set `TILE_SERVER_SERVERS_SSM=<parameter name>`. Before starting, and before `reload` / `restart` and the CLI commands that read it, tile-server copies the value to `CONFIG_DIR/servers.yaml`. If it can't read the parameter, the task does not start (you see it in the ECS events). Use a SecureString and keep passwords as `${KZ_ENV_…}` so the copy has no plain passwords. Parameters are limited to 4 KB (Standard) / 8 KB (Advanced). For more tenants than that, end the name with `/` (`TILE_SERVER_SERVERS_SSM=/kazamap-tile/tenants/`): tile-server reads the parameters directly under that path (not deeper ones), joins them in name order with a `# <name>` line before each, and copies the result. Write each one as block-style YAML listing one or more tenants (each starts with a tenant name at the beginning of a line, or has only comments; a parameter that doesn't, such as one that starts with indented lines, is an error and is named in the message, and so is the same tenant in two parameters). If nothing is under the path, it fails the same way. The task role needs `ssm:GetParametersByPath` on the path (`arn:…:parameter/kazamap-tile/tenants`)

### 4.4 Check before using it

```bash
kazamap-tile config check                       # the current servers.yaml (and db.yaml)
kazamap-tile config check --file /tmp/new.yaml  # a new file, before putting it in place
```

It checks the shape, connects to every tenant (DB, version, render user) and Redis, and changes nothing. A tenant that still needs §5's setup is shown with the command to run.

---

## 5. Add a tenant

Run the CLI inside an `all` container (`docker exec`, or ECS Exec on an `all` task).

1. Prepare the database (§3)
2. Add the entry:
   - File: `kazamap-tile tenant add <name> --host … --database … --user … --password-env KZ_ENV_… --system-schema … [--system-role …] [--auth key|none] [--role-mode switch|ignore]` — runs the same checks as startup, appends to `servers.yaml` (the old one is kept as `.bak`) and, with `auth: key`, **prints the new key once**. Add `render` by editing the file
   - SSM: edit the parameter (e.g. `aws ssm put-parameter --overwrite`). `tenant add` doesn't write to SSM
3. `kazamap-tile config check`
4. `kazamap-tile tenant setup <name> --su-user <admin user>` — creates the owner role and the schemas, runs the migrations, and (with `system_role`) creates the connection and render users if missing (or gives existing ones LOGIN and the `servers.yaml` password again) and grants what §3.2 lists. The admin user is used only here and never saved; type its password at the prompt or use `~/.pgpass` (inside a container there is usually no `~/.pgpass`; within one command the prompt asks once per admin user, host and port)
5. `kazamap-tile reload` — every task reads the new `servers.yaml` (no restart, other tenants keep serving). It prints each task's result
6. `kazamap-tile status` — the new tenant is `ok`
7. Try a tile: create a layer through `POST /v1/<name>/layers` and fetch `/v1/<name>/tiles/<layer_id>/<z>/<x>/<y>.pbf`

Avoid putting passwords on the command line (`--password`, `--su-password`): they show in `ps`, the shell history and ECS Exec session logs. The same goes for the key `tenant add` prints — if ECS Exec sessions are logged, run `tenant add` on your own machine against the file.

---

## 6. Run on ECS

This section lists what a production setup on ECS needs. The repository does not ship CDK / Terraform.

### 6.1 Services

| Service | `TILE_SERVER_MODE` | Reached from | Count |
|---|---|---|---|
| serve | `serve` | the load balancer (and CDN) | auto-scaling |
| all | `all` | the inside only (internal load balancer or Service Connect) | 1–2 |

Create (and deploy) `all` first: it runs the migrations. `serve` doesn't run them and answers 503 until the DB version matches.

### 6.2 Task definition

| Item | Value |
|---|---|
| Image | the tile-server image (port 3030; the CLI is `kazamap-tile` in the image) |
| Environment | `TILE_SERVER_MODE`, `TILE_PORT=3030`, `CONFIG_DIR=/var/lib/kazamap-tile`, `REDIS_URL=rediss://…`, `TILE_SERVER_SERVERS_SSM=<parameter>`, `TILE_SERVER_SHUTDOWN_TIMEOUT_SEC=25` |
| Secrets (from SSM / Secrets Manager) | `TILE_SERVER_API_KEY` (all; optional on serve — then it only opens the detailed status), `TILE_SERVER_STATUS_TOKEN` (for monitoring), every `KZ_ENV_…` that `servers.yaml` uses, `DATABASE_URL` / `DATABASE_SSL_CA` only if you also serve `default` |
| Volume | an **empty** task volume mounted at `CONFIG_DIR`. Don't use the image's `/app/config` |
| `stopTimeout` | at least `TILE_SERVER_SHUTDOWN_TIMEOUT_SEC` + 5 seconds (e.g. 40) |
| Init process | `linuxParameters.initProcessEnabled: true` (needed for ECS Exec to behave) |
| ECS Exec | enabled on the `all` service (to run `kazamap-tile`) |
| Logs | stdout (awslogs / FireLens) |

If you encrypt the config secrets (`TILE_SERVER_ENCRYPT_SECRETS=true`, or strict mode), give the key as `KZ_CONFIG_KEY` from secrets and set `KZ_CONFIG_KEY_AUTOGEN=off` — otherwise every task would make its own key in its empty volume.

When several tile-server processes run on one host (not ECS), give each a different `TILE_SERVER_TASK_ID`.

### 6.3 IAM

- **Execution role**: `ssm:GetParameters` on the parameters used in `secrets`, and `kms:Decrypt` (via SSM) for SecureStrings
- **Task role**: `ssm:GetParameter` on the `servers.yaml` parameter and `kms:Decrypt` (via SSM); for ECS Exec, `ssmmessages:CreateControlChannel`, `CreateDataChannel`, `OpenControlChannel`, `OpenDataChannel`; plus S3 if you use S3 export destinations
- **Only if you run `tenant move` on ECS** (§7.6), the task role also needs `ssm:GetParameterHistory` and `ssm:PutParameter` on the `servers.yaml` parameter (with a path, `<path>/*`), and on its KMS key `kms:Encrypt` (Standard parameters) and `kms:GenerateDataKey` (Advanced), both limited with `kms:ViaService` = `ssm.<region>.amazonaws.com` and `kms:EncryptionContext:PARAMETER_ARN` = that parameter. This lets a task that faces the internet rewrite its own configuration, so leave it off unless you need it
- An account's first ECS service needs the ECS service-linked role

### 6.4 Load balancer

- Health check: `GET /healthz`. It answers 200 while the process is alive, **even when a tenant's database is down** — one broken database must not make ECS replace every task
- Deregistration delay: about 30 seconds. On a deployment ECS deregisters the task, waits, then sends SIGTERM; tile-server then stops taking connections, finishes the requests it has (up to `TILE_SERVER_SHUTDOWN_TIMEOUT_SEC`) and puts running jobs back in the queue
- Health-check grace period on the serve service: about 60 seconds

### 6.5 Redis (ElastiCache)

- One Redis for all tasks and all tenants. `REDIS_URL=rediss://…` turns TLS on (verified with Node's built-in CAs, which cover ElastiCache)
- Set `maxmemory-policy` to `noeviction` (a custom parameter group). With the default (`volatile-lru`) Redis may drop queue keys, and BullMQ keeps warning
- Use a password (AUTH) and keep it reachable from tile-server only (§2.3)

### 6.6 Local storage

- `LOCAL_CACHE_DIR` is per task and disposable (a cache only)
- PMTiles without an export destination are written to the task's disk and can't be served by other tasks. On ECS use an S3 destination (`destinations.yaml`) or put `PMTILES_DIR` on EFS
- The image runs as the `node` user (uid 1000), not root. Whatever it writes — `CONFIG_DIR`, the key directory, `LOCAL_CACHE_DIR`, `PMTILES_DIR`, `dir` destinations, EFS — must be writable by uid 1000. A new named volume takes the owner from the image by itself; a volume created by an image before this change is owned by root, and the container stops at startup with the command to change it once (`docker compose run --rm --no-deps --user root --entrypoint chown tile -R 1000:1000 /var/lib/kazamap-tile`)
- On ECS Fargate, don't mount an empty task volume (`volumes` with no host or EFS) on `CONFIG_DIR` or the other directories: Fargate creates it owned by root with mode 0755, so uid 1000 can't write it and the task stops at startup. Leave them unmounted (the container's own writable layer; the image already gives these directories to `node`, and they start empty in every task anyway). For EFS, use an access point with POSIX user and root directory owner uid/gid 1000

---

## 7. Day-to-day operations

### 7.1 Watching

- `GET /healthz` → `{ result: true, status }` where `status` is `ok`, `degraded` (some tenant's DB unreachable or the wrong version, a config error, Redis unreachable, a queue stalled), `down`, or `unknown` (right after startup, before the first check)
- `GET /status` (or `/healthz?detail=1`) with the admin key or `TILE_SERVER_STATUS_TOKEN`: per tenant — DB reachable, DB version, pool counts (**`waiting` growing is the first sign of a clogged tenant**), tiles being made; per queue — counts and the age of the oldest waiting job. A tenant's own key (or nothing, for `auth: none`) shows that tenant only at `/v1/<tenant>/status`. Host names, user names, SQL and job contents are never shown
- `kazamap-tile status` — the same, for **every task** (each task writes its own state to Redis). Exit code 1 if anything is not ok
- Logs: a `[STATUS]` line whenever the status changes, e.g. `[STATUS] degraded (was ok): tenant "city-a": db_unreachable (55000)`. Build alarms on it (CloudWatch metric filter). `[SECURITY]` and `[CONFIG]` lines at startup and reload are worth an alarm too

### 7.2 Changing things

| What changed | How |
|---|---|
| `servers.yaml` (add / remove / change a tenant) | `kazamap-tile reload` |
| A tenant's database server or database (host, port, database) | `kazamap-tile tenant move` (§7.6) |
| Environment variables, secrets, the image | a deployment (`aws ecs update-service --force-new-deployment`, or a new task definition) |
| The same, without a load balancer (compose) | `kazamap-tile restart` is fine |

- **Behind a load balancer, don't use `restart`**: the process exits by itself, so the load balancer doesn't deregister it first, and requests get 502 until health checks catch up (tested: 28 of 97 requests). A deployment deregisters first (tested: all 200)
- `reload` checks every tenant of the new file first (as `config check`); if any check fails nothing changes, so remove a tenant whose DB is down in a reload of its own first
- `reload` waits only for the running jobs of tenants being removed or re-pointed (default up to 600 s, `--timeout`; `--force` doesn't wait). Unchanged tenants keep serving and keep running jobs
- `--at <time>` schedules a reload / restart; `--cancel` cancels it; `status` shows it

### 7.3 Removing a tenant

1. Remove its entry (file or SSM) and `kazamap-tile reload`
2. Its waiting jobs stay in the queue and fail as `unknown_tenant`. Clear them: `kazamap-tile queue clean <queue> --failed --tenant <name>`
3. tile-server doesn't drop the tenant's schemas or roles. Drop them yourself if you no longer need them

### 7.4 Upgrading tile-server

- Deploy the new image; the `all` task runs the migrations for every tenant at startup (one at a time per database — a lock prevents two tasks from running them together). `serve` tasks of the old version keep serving
- Tenants with `system_role` (owner role separate from the connection user) are **not** migrated at startup. After the deployment, run `kazamap-tile migrate --tenant <name> --su-user <admin user>` (or `--all`; with `--all`, give passwords through `~/.pgpass` or the prompt — `--su-password` and `PGPASSWORD` are refused, so one password isn't sent to every host; the prompt asks once per admin user, host and port, so tenants on the same server need it only once). Until then that tenant answers 503 (`DB_VERSION_GATEWAY`, `su_user_upgrade`)
- An upgrade that needs the server-level part (`migrate --server`) says so in its release notes

### 7.5 Queues

`kazamap-tile queue list [<queue>] [--tenant <name>] [--state <state>]`, `queue retry …`, `queue clean …` (each shows what it will do and asks for `yes`). The queues are in Redis, so the command works from any task.

### 7.6 Moving a tenant to another database (`tenant move`)

Use this when a tenant's database moves — to another server, another port, or another database on the same server. `tenant move` checks the new server's certificate, prepares the new database as `tenant setup` does, rewrites the tenant's block (the file, or the SSM parameter) and runs `reload`. The tenant name, its URLs and its key stay the same.

**Before you start**

- **Move the data yourself.** `tenant move` doesn't copy your tables (`pg_dump` / `pg_restore`, a snapshot, …). The tables in `render_select` must exist in the new database
- **Don't edit layers or maps of this tenant from when you dump the data (or take the snapshot) until the move is done** (with `--copy-system`, from when you start `tenant move`; until `reload` finishes, and with `--drop-old`, until the old target is removed). Whatever is saved in the meantime goes to the old database and is not copied
- Run it in an `all` container, in a terminal (ECS Exec on an `all` task is fine). Some steps ask questions and can't be answered with `--yes`
- On ECS with `servers.yaml` in SSM, the task role needs the write permission in §6.3

**Run it**

```bash
kazamap-tile tenant move city-a --host db-new.internal --su-user postgres
kazamap-tile tenant move city-a --database gis2 --system-role kazamap_tile_owner2 --su-user postgres --copy-system
```

Give only what changes (`--host`, `--port`, `--database`); the rest is taken from the current block. The users, passwords (`${KZ_ENV_…}` as written), `system_schema`, `render`, `render_select`, `auth` and `api_key_sha256` stay the same. `--su-user` is the admin user of the **new** server, used only for this command (as in §5).

What happens, in order:

1. It prints the current and the new target (`db-a.internal:5432/gis → db-new.internal:5432/gis`)
2. **The certificate.** It connects to the new server, shows its certificate (names, issuer, expiry, SHA-256 fingerprint) and tries to verify it with `--ca`, then the current block's `ssl.ca`, then this environment's CAs. If none of them verifies it and the server sent a self-signed certificate, it asks whether to trust it — compare the fingerprint with the server's certificate file (or root CA file) before you answer `y`. `--ca-fingerprint <sha256>` answers for you when it matches; `--yes` does not. Then it checks that the chosen settings really verify, and writes them into the block (`ssl.ca` as a PEM, §3.3). It never turns verification off
   - If you connect by IP address, the certificate names a host. Give `--servername <name in the certificate>` (or keep the current `ssl.servername`); it picks the name by itself only when you trusted a self-signed certificate
   - If the server doesn't accept TLS, it continues without TLS only when the current block has no `ssl` either
   - Then it shows the new block (passwords hidden, the PEM as its fingerprint) and asks whether to continue (`--yes` skips this question)
3. **The new database**, as `tenant setup` (§3.1, §5 step 4): it creates the owner role, the schemas and the users if missing, gives existing users LOGIN and the `servers.yaml` password again, runs the migrations and grants `render_select`. If some `render_select` tables are missing, it lists them and asks whether to continue (the layers that use them will fail); `--allow-missing-select` continues without asking, `--yes` does not. If you answer no, nothing is left in the new database
4. **The block.** It rewrites only this tenant's block (comments inside it are lost; other tenants and top-level comments stay). A file is written as `tenant add` does (the old one is kept as `.bak`; if someone changed the file meanwhile, it isn't written). With SSM it rewrites the one parameter that holds this tenant, after checking that nobody wrote the parameter since it was read, and prints the version to go back to
5. **`reload`** (§7.2), unless `--no-reload`. If `reload` fails, the new block is in place but the tasks still use the old target; it prints how to put the old block back (`.bak`, or the SSM version)
6. The old target is left as it was, and it prints where it is

**Options**

| Option | What it does |
|---|---|
| `--system-role <role>` | A new owner role (also written in the block). **Needed when you move to another database on the same server** with an owner role: the old owner role still owns the old database's schemas, so `tenant setup` won't make it the owner in the new database (it stops and says so) |
| `--copy-system` | Copies the layer definitions and map styles from the old database to the new one. Use it when you didn't restore tile-server's schema with your data. Both databases must be at the same tile-server version (otherwise run `kazamap-tile migrate --tenant <name>` on the old one first), and the new one must have none yet (if your restore already brought them, run again without `--copy-system`). Caches, jobs and error records are not copied; tiles are made again |
| `--drop-old` | After `reload` has reached every task, removes the old target: tile-server's two schemas in the old database and this tenant's roles on the old server (details below). Can't be used with `--no-reload` |
| `--old-su-user <user>`, `--old-su-password` | The admin user of the old server, for `--drop-old` (default: the `--su-user` name; `--su-password` is reused only when both are on the same host and port) |
| `--ca <PEM file>`, `--ca-fingerprint <sha256>`, `--servername <name>` | The certificate (step 2) |
| `--allow-missing-select` | Continue when `render_select` tables are missing (step 3) |
| `--no-reload` | Stop after writing the block; run `reload` yourself |
| `--yes` | Skip the plain "continue?" question. It never answers the certificate, the missing tables or the `--drop-old` name |

**`--drop-old`**

The old target can't be brought back once removed, so `--drop-old` is careful:

- It checks that it can log in to the old server before changing anything (so a mistyped password doesn't show up after the move)
- It removes nothing if the old and the new target turn out to be the same database (checked again right before removing), or if the new database has no layer definitions or map styles while the old one has some (you forgot `--copy-system` or the restore)
- It removes nothing if your own objects depend on tile-server's schemas (a view, a default value, a foreign key, … in another schema), or if an extension is installed in them — `DROP SCHEMA … CASCADE` would remove yours too
- Roles: the old connection user, render user and `system_role`. A role is **kept** if another tenant (or `db.yaml`) uses the same name, if it is privileged or is the admin user itself, if it owns anything outside the two schemas, or if it owns objects or has privileges in other databases. If the new block uses the same role on the same server, it only revokes `CONNECT` on the old database (while `PUBLIC` has `CONNECT` there — the default — the role can still connect; this is shown, and `PUBLIC` is not changed)
- It lists what it will remove, with the sessions now connected as each role (database and application name; right after `reload` the old pools may still be closing). Check them, then **type the tenant name** to go ahead. `--yes` doesn't skip this, and outside a terminal it stops before changing anything
- Your own tables and schemas in the old database are never touched
- If something fails, the move is not undone; it lists what was not removed. Remove the rest by hand

If you moved without `--drop-old`, remove the old target by hand later (§7.3 step 3): `tenant move` can't do it afterwards, because the old block is gone.

**Afterwards**

- `kazamap-tile status`: the tenant is `ok`
- Jobs queued for the old target fail with `tenant_target_changed` (§9)
- The command is logged as `[CLI_AUDIT]` lines (old and new target, how the certificate was trusted, its fingerprint, the SSM versions, what `--drop-old` removed). Passwords are never printed

---

## 8. Moving from another tile server

The outline for replacing a tile server that already serves these databases.

1. **Set up next to it**: prepare the databases (§3), write `servers.yaml` (§4), set up the tenants (§5). tile-server only adds its own schemas; the old server's objects stay, so both can run at the same time
2. **Check the clients' requests**: the URL scheme is different (`/v1/<tenant>/…`), and so are the request body (`POST /layers`) and the tile responses (empty tile = 204; an unknown layer = 404 `not_found`). Posting the same body again returns 409 `layer_id_already_exists` with the existing layer in `detail` — use it as a success. Layers stay until deleted; to have unused ones removed like a cache, create them with `tags: ["kazamap:auto"]` (removed after `GC_AUTO_LAYER_IDLE_DAYS`, default 7, without reads — the client then gets 404 and should create the layer again). Note how the old server names layers (the MVT layer name, feature properties) and compare
3. **Compare the tiles, not only the requests**: tile-server simplifies every layer at every zoom to 1 px of a 512 px tile (`ST_Simplify` keeping collapsed shapes, so small polygons and short lines stay as tiny shapes) and includes features in the tile buffer (256/4096, the same as `ST_TileEnvelope(…, margin => 256/4096)`). A server that doesn't simplify sends more vertices; with either, shapes smaller than 1/8 px fall out of the MVT grid. Fetch the same z/x/y from both servers and count the decoded features.
   - **Layers with many polygons get heavy when zoomed out** (several MB per tile). tile-server has no per-zoom processing: register a second, zoomed-out layer in the client (for example `ST_SnapToGrid` points with a count, drawn as a heatmap — what kazamap's own screens do) and switch between the two by zoom, or seed the heavy zooms
   - **Tessellated polygons** (municipalities, parcels, grids) can open small gaps and overlaps along shared edges when zoomed out. `simplify: "coverage"` on the layer simplifies the shared edges once (`ST_CoverageSimplify`; needs GEOS 3.12 or later — otherwise the layer row's `simplify_effective` says `"default"`; only polygon rows are affected — points and lines get the default simplification; slow when a tile holds many polygons)
4. **Switch clients one at a time**, tenant by tenant. Watch `kazamap-tile status` (pool `waiting`, queues) and the `[STATUS]` lines while traffic grows. Optionally seed heavy layers first
5. **Keep the old server running** until no client calls it (watch its access log), then stop it. Remove its objects from the databases only after that, and only if nothing else uses them

---

## 9. Common errors

| What you see | Meaning / fix |
|---|---|
| 404 `TENANT_GATEWAY` `tenant_not_found` | No such tenant in this task's `servers.yaml`. After editing SSM, run `reload` |
| 503 `TENANT_GATEWAY` `invalid_config` | That tenant's entry is wrong. The reason is in the startup / reload log; `kazamap-tile config check` |
| 503 `DB_VERSION_GATEWAY` with `tenant_setup: true` | The tenant was never set up: `kazamap-tile tenant setup <name> --su-user …` |
| 503 `DB_VERSION_GATEWAY` with `su_user_upgrade: true` | The version is behind and needs the admin user: `kazamap-tile migrate --tenant <name> --su-user …` (§7.4) |
| 503 `db_version_too_new` on new tasks during a deployment | An old image started against a database already migrated by the new one; finish the deployment |
| 503 `render_user_unavailable` | A keyless request needed the render user and it can't log in / `SET ROLE`. Fix the render user (§3.2); tile-server retries by itself |
| A task doesn't start: `servers pull` failed | The task role can't read the SSM parameter (or KMS) — §6.3 |
| `[SECURITY]` at startup | `auth: none` without a render user, a render user that can reach tile-server's tables, a shared user between tenants on one cluster, … Read the line; the fixes are in §3 |
| The container exits at startup: `… is not writable by node (uid 1000)` | The volume was created by an older image that ran as root. Change its owner once with the command in the message. On ECS Fargate, an empty task volume mounted there (§6.6) |
| Jobs failing with `tenant_target_changed` | They were queued for the tenant's previous database (before a reload changed it). Clear them with `queue clean --failed --tenant` |
| `tenant move` stops: `the certificate does not name <IP>` | You connect by IP address. Pass `--servername <name in the certificate>` (§7.6 step 2) |
| `tenant move` stops: the certificate is not signed by a CA this environment trusts, and the server did not send its root CA | Pass the CA with `--ca <PEM file>` |
| `tenant move` stops on the same server: `the owner role … also owns the schemas in …` | Give a new owner role with `--system-role` (§7.6); `tenant move` creates it |
| `tenant move --copy-system` stops: the tile-server schema in the new database already has rows | Your restore already brought them. Run again without `--copy-system` |
| `tenant move` stops: SSM parameter … was changed after it was read | Someone else wrote the parameter meanwhile. Nothing was written; run it again |
| `tenant move` stops: SSM parameter … is now version N, not M | Someone else wrote the parameter at the same moment, so it isn't known whose value is left; `reload` was not run. Compare the versions with the command in the message, fix the value, then run `kazamap-tile reload` |
| `tenant move` stops: the new value of SSM parameter … would be … bytes | The tenants in that parameter no longer fit 4 KB (Standard) / 8 KB (Advanced). Move some tenants to other parameters (§4.3). Nothing was written |
