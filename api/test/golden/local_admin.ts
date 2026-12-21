// Golden test for the parts of the local-admin bootstrap (manager/local_admin.ts) that do not use the DB.
//
// - how the password is decided: KAZAMAP_INITIAL_ADMIN_PASSWORD -> KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE -> generated (20 characters of base64url)
// - nothing is created (an exception) if the given password is shorter than 12 characters or the file cannot be read. A trailing newline of the file is dropped.
// - text of the credentials file
//
//   cd api && npx tsx test/golden/local_admin.ts
//
// The bootstrap itself (advisory lock, recreate, restore from demotion) needs a DB, so it was checked by hand against the dev DB.

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { CredentialsText, ResolveInitialAdminPassword } from "@src/manager/local_admin"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "local_admin.golden.json")

const dir = mkdtempSync(path.join(tmpdir(), "kazamap-local-admin-"))
const file = (name: string, content: string) => {
    const p = path.join(dir, name)
    writeFileSync(p, content)
    return p
}

const cases: [string, NodeJS.ProcessEnv][] = [
    ["none given -> generated", {}],
    ["literal value", { KAZAMAP_INITIAL_ADMIN_PASSWORD: "correct-horse-battery" }],
    ["literal value takes precedence over the file", { KAZAMAP_INITIAL_ADMIN_PASSWORD: "correct-horse-battery", KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE: file("a.txt", "from-the-file-123\n") }],
    ["file (trailing newline dropped)", { KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE: file("b.txt", "from-the-file-123\n") }],
    ["file (CRLF)", { KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE: file("c.txt", "from-the-file-123\r\n") }],
    ["file (inner newlines kept)", { KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE: file("d.txt", "line-one\nline-two\n") }],
    ["empty literal value counts as none given -> generated", { KAZAMAP_INITIAL_ADMIN_PASSWORD: "" }],
    ["literal value too short (11 characters)", { KAZAMAP_INITIAL_ADMIN_PASSWORD: "12345678901" }],
    ["exactly 12 characters", { KAZAMAP_INITIAL_ADMIN_PASSWORD: "123456789012" }],
    ["file too short (11 characters after dropping the newline)", { KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE: file("e.txt", "12345678901\n") }],
    ["unreadable file", { KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE: path.join(dir, "missing.txt") }],
]

const resolve = (env: NodeJS.ProcessEnv) => {
    try {
        const { password, generated } = ResolveInitialAdminPassword(env)
        // A generated value changes every time, so only its shape is checked
        return generated
            ? { generated, length: password.length, base64url: /^[A-Za-z0-9_-]+$/.test(password) }
            : { generated, password }
    } catch (e) {
        const message = (e as Error).message
        return { error: message.startsWith("ENOENT") ? "ENOENT" : message }
    }
}

const generated = new Set(Array.from({ length: 5 }, () => ResolveInitialAdminPassword({}).password))

compareGolden(GOLDEN_PATH, {
    password: cases.map(([label, env]) => ({ label, result: resolve(env) })),
    generated_differ_each_time: generated.size === 5,
    credentials_text: CredentialsText("PASSWORD-HERE", "http://localhost:8080/admin/login").split("\n"),
})
