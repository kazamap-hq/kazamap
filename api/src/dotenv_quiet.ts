// Loads .env (import this at the very top, before any other import). dotenv 17's `import "dotenv/config"` prints
// "injected env (0) from .env // tip: ..." on every load, which mixes into CLI output and server logs, so it is loaded quietly.
import dotenv from "dotenv"

dotenv.config({ quiet: true })
