/// <reference path="./pgpass.d.ts" />
import pgpass from "pgpass"
import type pg from "pg"

// SECURITY (secrets): password of the admin user for the upgrade CLI (migrate --su-user). Used by migrate.ts of the API and tile-server.
//
// Sources, in order: the argument (--su-password) -> PGPASSWORD (as psql does) -> .pgpass (PGPASSFILE, else ~/.pgpass)
// -> an interactive prompt (no echo; fails without a TTY).
// The argument and the environment variable can remain in the shell history or the process list. Typing it on the CLI is accepted
// anyway, because some users cannot prepare a .pgpass.
// node-postgres drops its built-in .pgpass reading in pg@9 (deprecation warning in pg 8.23), so a function is passed as password
// and calls pgpass itself. pg calls it only when the server asks for a password (not for trust or peer).

/**
 * Passwords typed at the prompt, per admin user@host:port, for the life of the process. When tenants on the same server follow
 * one another (e.g. `kazamap-tile migrate --all`), the user is asked only once; environments such as ECS tasks have no .pgpass.
 * The database is not part of the key, because a role is cluster-wide.
 * A different host is asked again, so one password is never sent to another host. A typo makes every tenant on that server fail (run again).
 */
const prompted = new Map<string, Promise<string>>()

/** Value for pg.ClientConfig's password. explicit is the password given by the argument (--su-password) */
export const SuPassword = (explicit?: string): NonNullable<pg.ClientConfig["password"]> => {
    if (explicit !== undefined) { return explicit }
    const fromEnv = process.env.PGPASSWORD
    if (fromEnv !== undefined) { return fromEnv }
    return async (params: { host?: string, port?: number, database?: string, user?: string } = {}) => {
        const fromFile = await new Promise<string | undefined>(resolve => pgpass(params, resolve))
        if (fromFile !== undefined) { return fromFile }
        if (!process.stdin.isTTY) {
            throw new Error(`SU_PASSWORD_NOT_FOUND: no password in --su-password, PGPASSWORD or .pgpass (${process.env.PGPASSFILE ?? "~/.pgpass"}) for ${params.user}@${params.host}:${params.port}/${params.database}, and no terminal to ask on`)
        }
        const key = `${params.user}@${params.host}:${params.port}`
        const known = prompted.get(key)
        if (known) { return known }
        const asked = promptHidden(`Password for ${key} (also used for the other tenants on this server): `)
        prompted.set(key, asked)
        // A cancel (Ctrl-C) is not remembered
        asked.catch(() => prompted.delete(key))
        return asked
    }
}

/** Reads one line from the terminal without echoing it. Ctrl-C cancels */
const promptHidden = (question: string): Promise<string> => new Promise((resolve, reject) => {
    const { stdin, stderr } = process
    let input = ""
    const finish = (error?: Error) => {
        stdin.off("data", onData)
        stdin.setRawMode(false)
        stdin.pause()
        stderr.write("\n")
        if (error) { reject(error) } else { resolve(input) }
    }
    const onData = (chunk: string) => {
        for (const ch of chunk) {
            if (ch === "\r" || ch === "\n" || ch === "\u0004") { return finish() }
            if (ch === "\u0003") { return finish(new Error("SU_PASSWORD_CANCELED")) }
            input = ch === "\u007f" || ch === "\b" ? Array.from(input).slice(0, -1).join("") : input + ch
        }
    }
    stderr.write(question)
    stdin.setEncoding("utf8")
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on("data", onData)
})
