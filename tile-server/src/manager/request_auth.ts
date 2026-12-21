import { AsyncLocalStorage } from "node:async_hooks"

/**
 * SECURITY (authentication, keyless requests): whether the current work comes from a keyless request (one that sent no key;
 * management endpoints only accept it with TILE_SERVER_AUTH=none or a tenant's auth: none). The router sets it per request,
 * and the worker sets it for jobs queued from a keyless request (the job's keyless). Being AsyncLocalStorage, it also covers
 * Promises inside the request or job and jobs queued from there.
 */
const store = new AsyncLocalStorage<{ keyless: boolean }>()

/** Runs fn as a keyless request */
export const RunAsKeyless = <T>(fn: () => T): T => store.run({ keyless: true }, fn)

/** Whether the current work comes from a keyless request */
export const IsKeylessRequest = (): boolean => store.getStore()?.keyless === true
