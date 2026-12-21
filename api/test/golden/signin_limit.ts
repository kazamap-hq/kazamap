// Golden test for the part of the sign-in rate limit (manager/signin_limit.ts) that does not use Redis.
//
// - Counting keys: separated per method, case-normalized, the email is not kept as is
//
//   cd api && npx tsx test/golden/signin_limit.ts
//
// The counting itself (window, limit, reset on success, concurrency) needs Redis, so it was checked by hand in the dev environment.

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { MAX_ATTEMPTS, SigninAttemptKey, WINDOW_SEC } from "@src/manager/signin_limit"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "signin_limit.golden.json")

const email = "Alice@Example.com"

compareGolden(GOLDEN_PATH, {
    max_attempts: MAX_ATTEMPTS,
    window_sec: WINDOW_SEC,
    key_password: SigninAttemptKey("password", email),
    key_local_admin: SigninAttemptKey("local-admin", "admin"),
    case_insensitive: SigninAttemptKey("password", email) === SigninAttemptKey("password", email.toLowerCase()),
    kinds_differ: SigninAttemptKey("password", "admin") !== SigninAttemptKey("local-admin", "admin"),
    no_plain_identifier: !SigninAttemptKey("password", email).toLowerCase().includes("example"),
})
