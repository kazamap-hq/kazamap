import { createReadStream, createWriteStream } from "node:fs"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

// Encodes export text as CP932 (Windows-31J).
// The table is built by reversing TextDecoder("shift_jis") (WHATWG Shift_JIS = CP932, the same table the import uses to convert to
// UTF-8), so no dependency is added. The reverse lookup follows the WHATWG Shift_JIS encoder: skip pointers 8272-8835 (the NEC-selected
// IBM extension at 0xED and 0xEE) and use the first pointer for each character. Characters that cannot be represented become "?" and are counted.

const REPLACEMENT = 0x3f

/** Glyph variants of JIS origin (e.g. from macOS) that are missing from the CP932 table but are written as the equivalent character, like the Windows CP932 conversion. */
const FALLBACK: Record<number, number> = {
    0x301c: 0x8160, // WAVE DASH -> FULLWIDTH TILDE
    0x2016: 0x8161, // DOUBLE VERTICAL LINE -> PARALLEL TO
    0x2212: 0x817c, // MINUS SIGN -> FULLWIDTH HYPHEN-MINUS
    0x00a2: 0x8191, // CENT SIGN -> FULLWIDTH CENT SIGN
    0x00a3: 0x8192, // POUND SIGN -> FULLWIDTH POUND SIGN
    0x00ac: 0x81ca, // NOT SIGN -> FULLWIDTH NOT SIGN
}

let table: Map<number, number> | null = null

/** Table from code point to two bytes (lead byte in the high byte). */
const doubleByteTable = (): Map<number, number> => {
    if (table) { return table }
    const decoder = new TextDecoder("shift_jis", { fatal: true })
    const map = new Map<number, number>()
    const leads = [...range(0x81, 0x9f), ...range(0xe0, 0xfc)]
    const trails = [...range(0x40, 0x7e), ...range(0x80, 0xfc)]
    for (const lead of leads) {
        for (const trail of trails) {
            const pointer = (lead - (lead < 0xa0 ? 0x81 : 0xc1)) * 188 + (trail - (trail < 0x7f ? 0x40 : 0x41))
            if (pointer >= 8272 && pointer <= 8835) { continue }
            let s: string
            try {
                s = decoder.decode(Uint8Array.of(lead, trail))
            } catch {
                continue
            }
            const cp = s.codePointAt(0)!
            if (s.length === 1 && !map.has(cp)) { map.set(cp, (lead << 8) | trail) }
        }
    }
    for (const [cp, code] of Object.entries(FALLBACK)) {
        if (!map.has(Number(cp))) { map.set(Number(cp), code) }
    }
    table = map
    return map
}

function* range(from: number, to: number) {
    for (let i = from; i <= to; i++) { yield i }
}

/** Encodes one character (code point) as CP932 bytes. Returns null if it cannot be represented. */
const encodeCodePoint = (cp: number, map: Map<number, number>): number[] | null => {
    if (cp < 0x80) { return [cp] }
    if (cp === 0x80) { return [0x80] }
    if (cp === 0xa5) { return [0x5c] }
    if (cp === 0x203e) { return [0x7e] }
    if (cp >= 0xff61 && cp <= 0xff9f) { return [cp - 0xff61 + 0xa1] }
    const code = map.get(cp)
    return code === undefined ? null : [code >> 8, code & 0xff]
}

/** Encodes a string as CP932 (characters that cannot be represented become "?"). unmappable is the number of characters replaced. */
export const EncodeCp932 = (text: string): { bytes: Buffer, unmappable: number } => {
    const map = doubleByteTable()
    const out = Buffer.allocUnsafe(text.length * 2)
    let n = 0
    let unmappable = 0
    for (const ch of text) {
        const bytes = encodeCodePoint(ch.codePointAt(0)!, map)
        if (bytes) {
            for (const b of bytes) { out[n++] = b }
        } else {
            out[n++] = REPLACEMENT
            unmappable++
        }
    }
    return { bytes: out.subarray(0, n), unmappable }
}

/** Copies a UTF-8 file to a CP932 file. Returns the number of characters that could not be represented. */
export const TranscodeFileToCp932 = async (src: string, dst: string): Promise<number> => {
    const decoder = new TextDecoder("utf-8")
    let unmappable = 0
    const transform = new Transform({
        transform(chunk: Buffer, _enc, cb) {
            const encoded = EncodeCp932(decoder.decode(chunk, { stream: true }))
            unmappable += encoded.unmappable
            cb(null, encoded.bytes)
        },
        flush(cb) {
            const encoded = EncodeCp932(decoder.decode())
            unmappable += encoded.unmappable
            cb(null, encoded.bytes)
        },
    })
    await pipeline(createReadStream(src), transform, createWriteStream(dst))
    return unmappable
}

/** Counts characters in a UTF-8 file that CP932 cannot represent (Shapefile and MapInfo are converted by ogr2ogr, so only the count is needed up front). */
export const CountCp932Unmappable = async (src: string): Promise<number> => {
    const map = doubleByteTable()
    const decoder = new TextDecoder("utf-8")
    let unmappable = 0
    const count = (text: string) => {
        for (const ch of text) {
            const cp = ch.codePointAt(0)!
            if (cp >= 0x80 && !encodeCodePoint(cp, map)) { unmappable++ }
        }
    }
    for await (const chunk of createReadStream(src)) { count(decoder.decode(chunk as Buffer, { stream: true })) }
    count(decoder.decode())
    return unmappable
}
