// Types for pgpass (a node-postgres dependency that ships none). Only the parts used here
declare module "pgpass" {
    const pgpass: (connInfo: { host?: string, port?: number | string, database?: string, user?: string }, cb: (password: string | undefined) => void) => void
    export default pgpass
}
