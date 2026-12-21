// Golden test for the TOTP parts (manager/totp.ts). Uses neither DB nor Redis.
//
// - Test vectors of RFC 4648 base32 (no padding), and lowercase, spaces, `=` and invalid characters when decoding
// - Test vectors of RFC 6238 Appendix B (SHA-1, 8 digits, secret is the ASCII "12345678901234567890")
// - Verification: the current step and one step either side pass, two steps away fails, a wrong shape (digits, non-digits) fails
// - The URL read by an authenticator app
//
//   cd api && npx tsx test/golden/totp.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { Base32Decode, Base32Encode, GenerateTotpSecret, TotpCode, TotpStepOf, TotpUri, VerifyTotp } from "@src/manager/totp"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "totp.golden.json")

const RFC_KEY = Buffer.from("12345678901234567890")
const SECRET = Base32Encode(RFC_KEY)
const NOW = 1111111109 * 1000
const key = Base32Decode(SECRET)!
const at = (d: number) => TotpCode(key, TotpStepOf(NOW) + d)
const generated = GenerateTotpSecret()

compareGolden(GOLDEN_PATH, {
    "01 base32 (RFC 4648)": {
        "write": ["", "f", "fo", "foo", "foob", "fooba", "foobar"].map(s => Base32Encode(Buffer.from(s))),
        "read": ["", "MY", "MZXQ", "MZXW6", "MZXW6YQ", "MZXW6YTB", "MZXW6YTBOI"].map(s => Base32Decode(s)?.toString()),
        "lowercase, spaces and = are allowed": Base32Decode("mzxw 6ytb oi==")?.toString(),
        "invalid characters": [Base32Decode("MZXW1"), Base32Decode("MZXW-6")],
    },
    "02 RFC 6238 Appendix B (SHA-1, 8 digits)": Object.fromEntries(
        [59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000].map(t => [String(t), TotpCode(RFC_KEY, TotpStepOf(t * 1000), 8)]),
    ),
    "03 verification (returns the difference between the matching step and the current step)": Object.fromEntries(
        [-2, -1, 0, 1, 2].map(d => {
            const step = VerifyTotp(SECRET, at(d), NOW)
            return [`${d} steps`, step === null ? null : step - TotpStepOf(NOW)]
        }),
    ),
    "04 shapes that fail": {
        "5 digits": VerifyTotp(SECRET, at(0).slice(1), NOW),
        "7 digits": VerifyTotp(SECRET, at(0) + "0", NOW),
        "non-digits": VerifyTotp(SECRET, "12345a", NOW),
        "empty": VerifyTotp(SECRET, "", NOW),
        "secret is not base32": VerifyTotp("not base32!", at(0), NOW),
        "secret is empty": VerifyTotp("", at(0), NOW),
    },
    "05 generated secret": { "length (20 bytes -> 32 characters)": generated.length, "base32": /^[A-Z2-7]+$/.test(generated), "differs each time": generated !== GenerateTotpSecret() },
    "06 URL": {
        "with host": TotpUri(SECRET, "admin", "map.example.jp:8443"),
        "without host": TotpUri(SECRET, "admin", undefined),
    },
})
