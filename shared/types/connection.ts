// Connection types for the DB and Redis. tile-server (which also runs standalone) reads them from helpers/db and helpers/redis, so this file imports no other types
// (setup.ts would pull in everything from the app.yaml types to the region pack types).

export interface ConnectionResult {
    host: string
    user?: string
    password?: string
    port: number
    database: string | number
}

export type DBConfig = ConnectionResult & { database: string }
export type RedisConfig = ConnectionResult & { database: number, tls?: boolean }
