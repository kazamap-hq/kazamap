const DB_VERSION_EN_US = {
    title: "Database version mismatch",
    reasons: {
        db_version_too_new: "The database was created by a newer version than this server.\nAsk your administrator to upgrade the server.",
        db_version_outdated: "The database migration has not been applied.\nAsk your administrator to run the migration.",
        db_version_incomplete: "The database migration stopped halfway.\nAsk your administrator to check it.",
        db_version_uninitialized: "The connected database has no kazamap system tables.\nAsk your administrator to check the connection settings.",
    } as Record<string, string>,
    suUserUpgrade: "The database migration has not been applied.\nIn this setup it is not applied automatically at startup. Ask your administrator to run the following command as the admin user.",
    suUserPlaceholder: "<admin-user>",
    versions: "Database: {db} / Server: {api}",
    reload: "Reload",
    startup: {
        phases: {
            session: "Checking your sign-in",
            connecting: "Connecting to the server",
            env: "Loading settings",
        },
        timeout: {
            title: "Could not connect to the server",
            body: "The server may still be starting, or there may be a network problem.\nWe will keep trying to connect.",
            reload: "Reload",
        },
    },
    switching: {
        title: "Switching the database connection",
        body: "An administrator is switching the database connection.\nThis page will reload automatically when it is done.",
    },
}

export default DB_VERSION_EN_US
