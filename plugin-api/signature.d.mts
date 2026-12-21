// Types for signature.mjs (read by harness/signature_cases.ts)
export declare const SIG_FILE: string
export declare const SIG_FORMAT: number

export type SignaturePayload = { format: number, id: string, version: string, contentHash: string, reviewedAt: string, expires: string, kid: string }
export type TrustKey = { x: string, notAfter?: string }
export type TrustRevoked = { id: string, version?: string, contentHash?: string, reason?: string }
export type Trust = { keys: Record<string, TrustKey>, revoked: TrustRevoked[], minimumVersions: Record<string, string> }
export type ParsedVersion = { nums: [number, number, number], pre: string | null }
export type PackSignatureResult =
    | { status: "signed", kid: string, reviewedAt: string, expires: string, contentHash: string }
    | { status: "unsigned", reason: string, detail?: string }

export declare const ExcludedFromContentHash: (rel: string, isDir: boolean) => boolean
export declare const PackContentHash: (dir: string) => string
export declare const SignaturePayloadJson: (p: { id: string, version: string, contentHash: string, reviewedAt: string, expires: string, kid: string }) => string
export declare const SignatureFileJson: (payloadJson: string, signatureB64: string) => string
export declare const ParseSignatureFile: (text: string) => { payload: SignaturePayload, payloadBytes: Buffer, signature: Buffer } | null
export declare const ParseTrust: (text: string) => Trust
export declare const ParseVersion: (v: unknown) => ParsedVersion | null
export declare const CompareVersions: (a: ParsedVersion, b: ParsedVersion) => number
export declare const VerifyPackSignature: (input: { dir: string, manifest: { id?: unknown, version?: unknown } | null | undefined, trust: Trust, now?: Date }) => PackSignatureResult
export declare const DecidePackAdmission: (result: PackSignatureResult, opts: { id: string, namedUnsigned: string[], trust: Trust }) => {
    admit: boolean,
    review: PackSignatureResult & { allowed?: "named" | "no_keys" },
}
