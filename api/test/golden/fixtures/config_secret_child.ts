// Child process of golden config_secret: encrypts concurrently starting with no key file, and prints the id of the key it created (or read) on one line.
// Importing common.ts would try to take the lock, which the parent holds, and wait forever. Not imported here.

import { ConfigKeyringInfo, EncryptConfigSecret } from "kazamap-shared/helpers/config_secret"

// Narrow the start-time gap between children (wait until the same moment, then create)
const startAt = Number(process.env.CHILD_START_AT ?? 0)
while (Date.now() < startAt) { /* busy wait */ }
EncryptConfigSecret("child-secret", "app:ai.api_key")
console.log(ConfigKeyringInfo().currentKeyId)
