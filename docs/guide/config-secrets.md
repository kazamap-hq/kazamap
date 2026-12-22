# Encrypting config secrets (administrators only)

> For: kazamap administrators (admin) and the people who run the server.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/config-secrets.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.** The api and tile-server logs point to §6 by its title ("When the key is lost"), so keep that title.
> Commands are for the bundled setup (`stack/`).
> §6.2 was run end to end on a throwaway DB and Valkey with a second api and tile-server (bundled DB, simple mode, encryption on), losing only the api's key and only the tile-server's key; both came back with these steps. The commands were then rewritten for compose. Not run: `\password` and the per-role passwords of strict mode (tested with ALTER ROLE in simple mode).

---

## 1. What config secrets are

kazamap's settings (YAML files) contain passwords and keys. We call these "config secrets".

- Database and Redis-compatible passwords
- The auth client_secret
- The mail password
- AI API keys
- Notification webhooks, and so on

With encryption on, these are written to the files encrypted. Even if the config files or their backups leak, they cannot be read without the key.

Values read from environment variables as `${KZ_ENV_…}` are not in the files, so they are not encrypted.

- **Strict mode**: always encrypted
- **Simple mode**: off at first. Turning it on is recommended (§3)

## 2. The key

The encryption key is kept in a different place from the config files.

- kazamap creates the key the first time it encrypts. In the bundled setup, the api keeps it in the `key_store` volume and the tile-server in the `tile_key_store` volume. The api and the tile-server have different keys
- To bring your own key, put 32 bytes in base64 in the environment variable `KZ_CONFIG_KEY` (e.g. made with `openssl rand -base64 32`). In the bundled setup, add it to `environment` of both the api and the tile-server in `docker-compose.override.yml`. Use a different key for each
- To stop kazamap from creating a key, set `KZ_CONFIG_KEY_AUTOGEN=off` (for example on ECS, when the key is always passed in from outside)

**Back up the key volumes separately from the config volume.** If the key is lost, the encrypted secrets cannot be read (§6). `docker compose down -v` deletes the key volumes too. The actual volume names have the compose project name in front: `kazamap_key_store` and `kazamap_tile_key_store`. For the steps, see [Backup and restore](backup.md).

If the key value is wrong, or the key file cannot be read (permissions, etc.), the api does not start (this shows under `[CONFIG]` in the api's log).

## 3. Turning encryption on

Click :icon-person: at the top right, open "System settings" and choose "Info" on the left. The "Config secrets" box shows the current state.

If it is off, click "Turn on encryption". Secrets already in the files are encrypted right away. A `.bak` with plain-text secrets is removed (so the `.bak` in [When you cannot sign in](auth-recovery.md) §2 is not there until the next save). You can also turn it on with "Encrypt config secrets" in the "Database" step of setup.

- It cannot be turned off from the screen
- If you run several api instances, restart the others after turning it on
- The tile-server's settings are encrypted at the same time. If the tile-server could not be told, check that the tile-server is running and click "Tell the tile-server again"

## 4. Checking the state and encrypting again

When it is on, the box shows "Config secrets are saved encrypted (key xxxxxxxx)." `xxxxxxxx` is the key ID (8 letters and digits). If some secrets need attention, their count and where they are (file and field) are shown too.

| Shown | Meaning |
|---|---|
| plain text | A secret that is not encrypted (e.g. written into the YAML by hand) |
| encrypted with an old key | A secret encrypted with an earlier key (§5) |
| unreadable | A secret that cannot be read because the key does not match (§6) |

If there are plain-text secrets or secrets encrypted with an old key, click "Encrypt" to rewrite them with the current key.

- `.bak` files are rewritten too. A `.bak` with plain-text secrets is removed
- Then old key files no longer used are removed. Earlier backups of the config that only those keys can read will no longer be readable. To keep those backups usable, back up the key volume first

## 5. Rotating the key

### 5.1 The api's key (kept in a file)

1. Back up the key volume (`key_store`)
2. Click "Rotate the key" in the "Config secrets" box of "Info". A new key is created and every secret is rewritten
3. When it is done, back up the key volume again

- The tile-server's key does not change (§5.3)
- If you run several api instances that do not share the key volume, restart the others
- While rotating (usually an instant), saving the config in other processes that use the same key volume waits for up to 10 seconds

To restore an old backup written with an earlier key, you need that key. If rotation stops partway, the old key is kept, so the secrets can still be read. Fix the cause and click "Encrypt" to finish.

### 5.2 The api's key (given by an environment variable)

It is not rotated from the screen.

1. Put the new key in `KZ_CONFIG_KEY` and the old key in `KZ_CONFIG_KEY_PREVIOUS`, and recreate the api (`docker compose up -d api`; `restart` does not read new environment variables)
2. Click "Encrypt"
3. When nothing is left "encrypted with an old key", remove `KZ_CONFIG_KEY_PREVIOUS` and recreate the api again

### 5.3 The tile-server's key

Rotate the tile-server's key with the tile-server's command. No restart is needed.

```bash
docker compose exec tile kazamap-tile config rekey
```

If it stops partway, run it again with `--resume`. If encryption is not on, it does nothing.

If the tile-server's key is given by an environment variable, this command does not rotate it.

1. Put the new key in `KZ_CONFIG_KEY` and the old key in `KZ_CONFIG_KEY_PREVIOUS`, and recreate the tile-server (`docker compose up -d tile`)
2. Run `docker compose exec tile kazamap-tile config rekey --resume`
3. Remove `KZ_CONFIG_KEY_PREVIOUS` and recreate the tile-server again

## 6. When the key is lost

Secrets that do not match the key are treated as missing. The api and the tile-server still start, but what works depends on which secrets cannot be read.

- **The database password** (always there in the bundled setup): kazamap cannot connect to the database. Even the server admin account cannot sign in, and it cannot be fixed from the screen (§6.2)
- **The Redis-compatible password** (if you run your own Redis with a password): likewise, nobody can sign in (§6.2)
- **Everything else** (AI keys, the mail password, the auth client_secret, webhooks, etc.): only that feature stops working. The "Config secrets" box in "Info" shows where the unreadable secrets are, so enter them again in System settings

Check the logs to see which secrets cannot be read.

```bash
docker compose logs api tile | grep 'cannot be read'
```

### 6.1 If you have a backup of the key

Put it back in the key volume and restart the api (or the tile-server).

- To restore it as the current key, name it `config.key`
- An earlier key can be read if named `config.key.<key ID>` (it is not used if the ID in the name differs from the ID of the key inside)
- Set both to `chmod 600`

### 6.2 If there is no key and the database password cannot be read

Set a new database password and write it to the config files as plain text. With the bundled DB, the api and the tile-server use the same DB user (`kazamap` by default) and password, so fix both even if only one of the keys was lost.

1. Set a new password. If you noted the password at the end of setup, skip this step and use that value

   ```bash
   docker compose exec db psql -U kazamap -d kazamap
   ```

   ```
   kazamap=# \password kazamap
   ```

   With `\password`, the new password is not left in the shell history or the database log. Inside the bundled DB container you can connect without a password. If your setup changed `POSTGRES_USER`, use that name instead

2. Write the new password as plain text to `password:` in `db.yaml` of both the api and the tile-server, in single quotes. The encrypted value may be wrapped onto the line after `password: >-`, so replace that line too

   ```bash
   NEW='<new password>'
   docker compose exec api  sed -i -e "/^password: >-\$/{N;s/.*/password: '$NEW'/}" -e "s/^password: enc:v1:.*/password: '$NEW'/" /var/lib/kazamap/db.yaml
   docker compose exec tile sed -i -e "/^password: >-\$/{N;s/.*/password: '$NEW'/}" -e "s/^password: enc:v1:.*/password: '$NEW'/" /var/lib/kazamap-tile/db.yaml
   ```

   - In strict mode, fix each role's `password:` under `roles:` the same way (`\password <login role>` for each role). The commands above only fix the top-level `password:`
   - If your own Redis has a password, also rewrite `password:` in `redis.yaml` as plain text

3. Restart the api and the tile-server. A running api or tile-server does not read the rewritten config files

   ```bash
   docker compose restart api tile
   ```

4. Sign in with the server admin account and click "Encrypt" in the "Config secrets" box of "Info". A new key is created and nothing is left in plain text. Enter the fields still shown as "unreadable" again in System settings ("Encrypt" skips unreadable secrets)

5. Encrypt the tile-server's settings again. If the tile-server's key was lost too, this command creates a new one

   ```bash
   docker compose exec tile kazamap-tile config rekey --resume --yes
   ```

6. Back up the key volumes (`key_store` and `tile_key_store`) again

### 6.3 Things to watch out for

**Don't save a file with unreadable secrets until you have entered them again.** If you save other fields without the key, the unreadable secrets are removed from the file.

An encrypted value copied to another place in the YAML cannot be read. When editing by hand, write secret fields again as plain text (they are encrypted the next time you click "Encrypt").
