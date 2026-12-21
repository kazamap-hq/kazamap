# migrate/v1: versioned tables for API v1

One tile-server can be used by kazamap instances of different versions at the same time, so a change that breaks a table's shape is made in a new table named after the version.
In SQL it is written `$T_v1{map_configs}` (expands to `"<schema>"."<prefix>map_configs_v1"`). `$T{...}` is a table that does not depend on the version (the same table as in v0).

- Version directories (`v0.0.0/` and so on) have the same layout as in `migrate/v0/` and are recorded in the `v1` track rows of `db_versions`. At startup they run after `v0`
- While there is no breaking change, columns are added to the `$T{}` tables (in `migrate/v0/`). v1 (multiple DBs) itself does not change any table's shape, so there are no versions yet
- Data is not shared across versions
