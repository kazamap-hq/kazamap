// Issues and verifies official review signatures. Used by the pack repository's signing job (template .github/workflows/sign.yml).
// Never runs pack code (it only reads files and computes the hash). Depends on Node, plus the aws CLI when using KMS.
//
//   node plugin-api/sign.mjs sign <pack dir> --kid <kid> (--kms-key <KMS key ARN or alias> | --key-file <Ed25519 private key PEM>)
//                                [--days <days valid; default 400>] [--out <file; default <pack>/kazamap-plugin.sig>]
//       Writes the signature file. The KMS key is ECC_NIST_EDWARDS25519, signed with ED25519_SHA_512 (MessageType RAW).
//       A local key (--key-file) is only for the cases and for trying it out.
//   node plugin-api/sign.mjs verify <pack dir> [--trust <trust table; default plugin-api/trust.json>] [--public-key <kid>=<x>]
//       Verifies the signature and prints the result (exits 1 if it does not verify). --public-key adds a key to the trust table
//       (to verify with the KMS public key right after signing).
//   node plugin-api/sign.mjs public-key (--kms-key <ARN> | --key-file <PEM>)
//       Prints the public key (32 bytes, base64url) to write in the trust table (keys.<kid>.x in trust.json)
//   node plugin-api/sign.mjs hash <pack dir>
//       Prints contentHash
import { execFileSync } from "node:child_process"
import { createPrivateKey, createPublicKey, sign as cryptoSign } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PackContentHash, ParseTrust, SIG_FILE, SignatureFileJson, SignaturePayloadJson, VerifyPackSignature } from "./signature.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const [cmd, ...rest] = process.argv.slice(2)
const flag = name => {
    const i = rest.indexOf(`--${name}`)
    return i >= 0 ? rest[i + 1] : undefined
}
const positional = rest.find((a, i) => !a.startsWith("--") && (i === 0 || !rest[i - 1].startsWith("--")))
const die = msg => { console.error(`[sign] ${msg}`); process.exit(2) }

/** SPKI DER (from KMS GetPublicKey) or PEM key -> 32 bytes as base64url */
const rawX = keyObject => {
    const jwk = keyObject.export({ format: "jwk" })
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") { die("the key is not Ed25519") }
    return jwk.x
}

const kmsPublicKey = keyId => {
    const der = execFileSync("aws", ["kms", "get-public-key", "--key-id", keyId, "--query", "PublicKey", "--output", "text"], { encoding: "utf8" }).trim()
    return createPublicKey({ key: Buffer.from(der, "base64"), format: "der", type: "spki" })
}

/** Ed25519 signature (64 bytes, base64) over the payload bytes */
const signBytes = (bytes, { kmsKey, keyFile }) => {
    if (kmsKey) {
        // Through a temp file (fileb://). The payload is a few hundred bytes, within the KMS RAW limit (4096 bytes)
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kz-sign-"))
        try {
            const msg = path.join(tmp, "payload")
            fs.writeFileSync(msg, bytes)
            const out = execFileSync("aws", [
                "kms", "sign", "--key-id", kmsKey, "--message", `fileb://${msg}`, "--message-type", "RAW",
                "--signing-algorithm", "ED25519_SHA_512", "--query", "Signature", "--output", "text",
            ], { encoding: "utf8" }).trim()
            return out
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true })
        }
    }
    const key = createPrivateKey(fs.readFileSync(keyFile))
    return cryptoSign(null, bytes, key).toString("base64")
}

const readManifest = dir => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8")) } catch (e) { die(`kazamap-plugin.json: ${e.message}`) }
}

if (cmd === "hash") {
    if (!positional) { die("usage: sign.mjs hash <pack dir>") }
    console.log(PackContentHash(path.resolve(positional)))
} else if (cmd === "public-key") {
    const kmsKey = flag("kms-key")
    const keyFile = flag("key-file")
    if (!kmsKey === !keyFile) { die("give one of --kms-key or --key-file") }
    console.log(rawX(kmsKey ? kmsPublicKey(kmsKey) : createPublicKey(createPrivateKey(fs.readFileSync(keyFile)))))
} else if (cmd === "sign") {
    const dir = positional ? path.resolve(positional) : die("usage: sign.mjs sign <pack dir> --kid <kid> (--kms-key <arn> | --key-file <pem>)")
    const kid = flag("kid") ?? die("--kid is required")
    const kmsKey = flag("kms-key")
    const keyFile = flag("key-file")
    if (!kmsKey === !keyFile) { die("give one of --kms-key or --key-file") }
    const days = Number(flag("days") ?? 400)
    if (!Number.isInteger(days) || days < 1 || days > 1000) { die("--days must be 1..1000") }
    const manifest = readManifest(dir)
    if (manifest.id !== path.basename(dir)) { die(`the manifest id ${JSON.stringify(manifest.id)} differs from the directory name ${path.basename(dir)}`) }
    if (manifest.kind === "bundle") { die("bundles are not signed; sign each pack in it") }
    const now = new Date()
    const iso = d => d.toISOString().replace(/\.\d{3}Z$/, "Z")
    const payloadJson = SignaturePayloadJson({
        id: manifest.id, version: String(manifest.version), contentHash: PackContentHash(dir),
        reviewedAt: iso(now), expires: iso(new Date(now.getTime() + days * 86400_000)), kid,
    })
    const signature = signBytes(Buffer.from(payloadJson, "utf8"), { kmsKey, keyFile })
    const out = path.resolve(flag("out") ?? path.join(dir, SIG_FILE))
    fs.writeFileSync(out, SignatureFileJson(payloadJson, signature))
    console.log(`[sign] ${out}: ${payloadJson}`)
} else if (cmd === "verify") {
    const dir = positional ? path.resolve(positional) : die("usage: sign.mjs verify <pack dir> [--trust <file>] [--public-key <kid>=<x>]")
    const trust = ParseTrust(fs.readFileSync(flag("trust") ?? path.join(here, "trust.json"), "utf8"))
    const extra = flag("public-key")
    if (extra) {
        const kid = extra.slice(0, Math.max(0, extra.indexOf("=")))
        const x = extra.slice(extra.indexOf("=") + 1)
        if (!kid || !x) { die("--public-key must be <kid>=<x>") }
        trust.keys = { ...trust.keys, [kid]: { x } }
    }
    const result = VerifyPackSignature({ dir, manifest: readManifest(dir), trust })
    console.log(JSON.stringify(result))
    process.exit(result.status === "signed" ? 0 : 1)
} else {
    die("usage: sign.mjs (sign | verify | public-key | hash) …")
}
