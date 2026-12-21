const ROLE_EN_US = {
    label: "Role",
    none: "No role",
    default_mark: "default",
    not_configured_mark: "no connection configured",
    use_default: "Back to the default role",
    switch_confirm: "Switch the role to \"{role}\"? Visible tables and maps change, so the open screens are reloaded (unsaved changes are lost).",
    switch_ai_running: "The AI conversation is running. It will be stopped, and the role switches after the running tools finish.",
    switch_ok: "Switch",
    switch_failed: "Could not switch the role.",
    hint: "Tables, maps and SQL use the rights of the current role.",
    hint_strict: "Strict mode: tables, maps, SQL and imports use the rights of the current role.",
    required: "Choose a role. In strict mode, tables, maps, SQL and imports need a role (admins too).",
    required_unchosen: "Choose a role. Tables, maps, SQL and imports are unavailable until you do.",
    required_none: "You have no usable roles. In strict mode, tables, maps, SQL and imports need a role. Ask an admin to give you one.",
    not_configured: "No connection is configured for the current role \"{role}\", so tables, maps, SQL and imports are unavailable. Tell an admin.",
    not_configured_admin: "No connection is configured for the current role \"{role}\", so tables, maps, SQL and imports are unavailable (admins too).\nAdd a login connection for this role to roles in db.yaml of the api and the tile-server.",
    not_configured_other: "Switching to another role makes them available (\"Role\" at the top of the screen).",
    required_none_admin: "You have no usable roles. In strict mode, tables, maps, SQL and imports need a role (admins too). Give yourself a role with \"Change usable roles\" in the user list, then choose it at the top of the screen.",
}

export default ROLE_EN_US
