# When you cannot sign in (administrators only)

> For: kazamap administrators (admin) and the people who run the server.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/auth-recovery.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Commands are for the bundled setup (`stack/`).
> Not run yet: the command that copies `auth.yaml.bak` (§2) and the command that deletes `local_admins` (§3.1) were written from the code and the shape of public-url §4. The `kazamap` commands in §3 and §4 are checked by the api's golden test. The command that clears the attempt counts (§4) was run on a Valkey with no keys to delete, and psql inside the bundled DB container connects without a password (trust).

---

## 1. Sign in with the server admin account first

If a wrong auth setting is saved, nobody may be able to sign in, administrators included. In that case, sign in with the **server admin account** and fix it.

The server admin account is an administrator account that can always sign in with a password, whatever the auth settings are. It works even when the IdP is down.

1. Open the kazamap URL with `/admin/login` added to the end. You can also open it from "Sign in with the server admin account" at the bottom of the sign-in screen
2. Enter `admin` as the username and the server admin account's password. If two-factor authentication is set up, then enter the code from your authenticator app (without the app, use "Use a recovery code")
3. Click :icon-person: at the top right, open "System settings", fix "Authentication" and save

The server admin account also has an attempt limit (§4).

The first password of the server admin account was printed in the api's log at setup, and saved to `INITIAL_ADMIN_CREDENTIALS.txt` in the config folder ([First setup](first-setup.md) §7). If you don't know the password, see §3.

## 2. Go back to the previous auth settings

If you cannot open the screens, or don't know what went wrong, go back to the previous settings on the server.

Each time settings are saved, kazamap keeps the content from before saving as `<name>.yaml.bak`. For the auth settings, this is `auth.yaml.bak` in the config folder (in the bundled setup, `/var/lib/kazamap` in the api container). Copy it to `auth.yaml`.

```bash
docker compose exec api sh -c 'cp /var/lib/kazamap/auth.yaml.bak /var/lib/kazamap/auth.yaml'
```

- No restart is needed. It is read again within about 2 seconds
- Other auth settings changed in the same save also go back
- `.bak` holds only the previous content. After two saves, the content before that is gone
- If the copied `auth.yaml` cannot be read, kazamap keeps running with the settings it had (this shows in the api's log)
- Right after turning on config secret encryption, for example, there may be no `.bak` (a `.bak` with plain-text secrets is removed. [Encrypting config secrets](config-secrets.md) §3). In that case, fix it with the server admin account (§1)

If you delete `auth.yaml`, the running api keeps the settings it had. After the api restarts, only the server admin account can sign in (it does not become "no auth").

## 3. If you don't know the server admin account's password

Make a new password for the server admin account on the server. Do the same if you lost the password and two-factor authentication.

```bash
docker compose exec api kazamap local-admin reset-password
```

It shows what it will do. Type `yes`, and the new password is shown once. It is not written to the api's log or to a file, so note it there. If the api is stopped, use `docker compose run --rm api kazamap local-admin reset-password` instead.

- The old password stops working, and two-factor authentication is turned off. Turn it on again from the account menu after signing in
- Earlier sessions are signed out, and AI tools connected to the account are disconnected. AI keys you registered on screen no longer work, so register them again
- Layers and maps made with the server admin account stay
- If `INITIAL_ADMIN_CREDENTIALS.txt` is left in the config folder, it has the first password, which no longer works. Delete it

### 3.1 To choose the password yourself

Create the server admin account again with the password in the api's environment variable `KAZAMAP_INITIAL_ADMIN_PASSWORD` (12 characters or more).

1. In the bundled setup, add it to `environment` of the api in `docker-compose.override.yml`. To pass it as a docker secret, put the file path in `KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE`
2. Delete the rows of `local_admins` in kazamap's schema in the database (`kazamap` in the bundled setup)

   ```bash
   docker compose exec db psql -U kazamap -d kazamap -c 'DELETE FROM kazamap.local_admins'
   ```

3. Recreate the api with `docker compose up -d api` (`restart` does not read new environment variables). It creates the account with that password
4. When done, remove the environment variable

With the bundled DB and the default setup, the schema name is `kazamap`. If you use an existing DB or changed the name, check `system_schema` (and `system_prefix`, which goes before the table names) in `db.yaml`.

```bash
docker compose exec api grep -E 'system_(schema|prefix)' /var/lib/kazamap/db.yaml
```

- The password is not printed in the log or written to `INITIAL_ADMIN_CREDENTIALS.txt`
- If it is shorter than 12 characters, the account is not created (this shows in the api's log)
- As in §3, two-factor authentication is turned off and earlier sessions are signed out

## 4. If someone who signs in with a password cannot sign in

If someone who signs in with a password forgets it, an administrator gives them a password reset link ([Managing users](users.md) §7).

If no administrator can open the screens, make the link on the server. Pass it to the user by another channel (it is valid for 30 minutes; for a user who has not set a password yet, it is an invitation link valid for 7 days).

```bash
docker compose exec api kazamap user reset-password <email>
```

If there are more than 10 sign-in attempts for one account within 15 minutes, "Too many attempts." is shown and sign-in stops working. The 15 minutes count from the first attempt, so the wait is 15 minutes at most. A successful sign-in resets the count.

The server admin account and two-factor authentication codes are counted the same way. The count is per account, so if someone else keeps trying the same account, its owner cannot sign in either. If it is urgent, clear the counts on the server (for the bundled setup).

```bash
docker compose exec redis-app sh -c "valkey-cli --scan --pattern '*signin_attempts:*' | xargs -r valkey-cli del"
```

This clears the counts for everyone. If someone keeps trying, the account will soon be locked again unless you stop the source.

## 5. If a disabled user cannot sign in

A user who sees "This account has been disabled by an administrator." was disabled by an administrator. Re-enable them with "Re-enable" in "Manage users" ([Managing users](users.md) §6).
