// When a change to a config file (<key>.yaml in CONFIG_DIR) takes effect.
// Read by shared/helpers/config.ts (also used by tile-server), so this file depends on no other types. The web UI settings screen and logs use it too.

/**
 * - immediate: takes effect from the next read. The writing process sees it at once; other processes reading the same CONFIG_DIR
 *   (other API replicas) and hand-edited YAML take effect after CONFIG_RECHECK_MS (Get in shared/helpers/config.ts checks mtime and rereads)
 * - restart: takes effect when the API restarts (connections and pools are rebuilt)
 * - flow: changed through a dedicated flow (changing the db connection target)
 */
export type ConfigApply = "immediate" | "restart" | "flow"

export const CONFIG_APPLY = {
    app: "immediate",
    auth: "immediate",
    redis: "restart",
    db: "flow",
} as const satisfies Record<string, ConfigApply>

export type ConfigApplyKey = keyof typeof CONFIG_APPLY

/** Interval (ms) for checking writes by other processes and hand-edited YAML. For immediate keys only. */
export const CONFIG_RECHECK_MS = 2000

/**
 * Keys in immediate sections that still take effect only after the API restarts even if the file is reread (used once at startup).
 * The settings screen shows "takes effect on restart" for them. Paths are dot-separated inside the section.
 */
export const CONFIG_RESTART_KEYS: Partial<Record<ConfigApplyKey, readonly string[]>> = {
    app: [
        // Concurrency of the import worker (BullMQ), passed when the worker is created
        "import.concurrency",
        // Scheduled imports. Setting false takes effect at once (checked and skipped before a run), but registering the times after setting true again happens at worker startup (ReconcileSchedules)
        "import.sync.enabled",
        // Concurrency of the data export worker, passed when the worker is created, like imports
        "data_export.concurrency",
        // First argument of the advisory lock. While processes hold different values (reread interval, replicas), locks on the same target do not exclude each other
        "transaction.advisory_lock_class",
    ],
}
