// The srvx type definitions used by @tus/server (2.x) import types of runtimes other than Node (AWS Lambda, Bun, Cloudflare, Deno,
// Service Worker). The api runs on Node only and is type-checked with skipLibCheck: false, so only the names srvx refers to are
// declared as any. No effect at runtime. When upgrading srvx adds names, add the ones tsc reports.
declare module "aws-lambda" {
    export type Context = any
    export type APIGatewayProxyEvent = any
    export type APIGatewayProxyEventV2 = any
}
declare module "bun" {
    export namespace Serve { type Options<T = any> = any }
    export type Server<T = any> = any
}
declare module "@cloudflare/workers-types" {
    export type ExecutionContext = any
    export type ExportedHandlerFetchHandler<A = any, B = any> = any
}
declare module "cloudflare:workers" {
    export const env: any
}
declare namespace Deno {
    type ServeOptions = any
    type ServeHandlerInfo<T = any> = any
    type NetAddr = any
    type HttpServer<T = any> = any
}
type FetchEvent = any
