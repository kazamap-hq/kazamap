// For golden tests: stands in for the import child process. Sends progress once and then stays stopped (checks that cancellation kills it with SIGKILL).
process.once("message", () => {
    process.send({ type: "progress", progress: { stage: "reading", processed_rows: null, total_rows: null } })
    setInterval(() => undefined, 1000)
})
