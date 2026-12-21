// For golden tests: stands in for the import child process. After receiving input it dies with SIGBUS, the same signal as a native crash.
process.once("message", () => process.kill(process.pid, "SIGBUS"))
