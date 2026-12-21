# migrate/server: server migrate

Holds changes that need an admin user (su): schemas, extensions, GRANTs, owner settings. Version directories (`v0.0.0/` and so on) have the same layout as in `migrate/v0/`
and are recorded in the `server` track rows of `db_versions`.

- Not run by the automatic migrate at startup. For a tenant, run `kazamap-tile tenant setup <name>` or `kazamap-tile migrate --server --su-user <admin user>`;
  for default (db.yaml), the web UI setup (`POST /setup`) or `kazamap-tile migrate --server --su-user <admin user>`
- Runs after the version tracks (`v0`, `v1`, ...); `db_versions` is created by `0-initial.sql` of `v0`
- Files run as the admin user (no SET ROLE to the owner role). Only the `db_versions` record is written as the owner role
- The initial preparation of the schemas, the owner role, extensions and the connection user's membership is done by code (`PrepareOwnerRole` in `shared/helpers/owner_role.ts`), not here.
  Only later privilege changes go here
- There are no versions yet (while there are none, every DB reads as up to date). Adding a version makes existing DBs outdated on this track (503 `db_version_outdated`),
  and they stop until an admin runs `migrate --server`
