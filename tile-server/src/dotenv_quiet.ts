// Loads .env (import this at the top of the file, before other imports). dotenv 17's `import "dotenv/config"` prints
// "injected env (0) from .env // tip: ..." on every load, which mixes into CLI output and server logs, so load it quietly.
import dotenv from "dotenv"

dotenv.config({ quiet: true })
