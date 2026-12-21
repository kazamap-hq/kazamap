// Golden test that checks, with synthetic packs and the core alone, the language pack hooks (search reading, coordinate parsing, long vowel marks between digits, address variants).
// Needed because once the Japanese pack lives in a separate repository, breaking a core hook would not be noticed by the core CI.
// Uses no DB (DuckDB only). Runs regardless of installed packs (loads only the synthetic packs).
//
// - reading: only the earlier pack is used; a key that is not a string becomes ""; isReading counts only when true
// - parseCoordinate: out of range or non-finite values are dropped and the core reading is used; rounded to 1e-9 degrees; a null that is not an exception goes to the next
// - words.digitDashes: JS (NormalizeHyphen) and DuckDB (kz_hyphen) give the same result; escaping of special characters in a character class (] ^ - \)
// - words.addressVariants: address comparison (AddressInMunicipality)
// - not narrowed by the enabled regions (same as translations): works even if a region pack of the same bundle is stopped. Encodings stay narrowed.
// - api translations (texts): the xlsx date format falls back to the core format if it has characters that cannot go in XML; the pack's English translation is not applied to an English destination; a translation matching only the language is used
//
//   cd api && npx tsx test/golden/language_hooks.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "language_hooks.golden.json")

const registry = await import("kazamap-shared/plugin/registry")
const { SearchReadingKey, IsReadingQuery } = await import("kazamap-shared/helpers/search_reading")
const { ParseCoordinateQuery } = await import("kazamap-shared/helpers/coordinate_query")
const { NormalizeHyphen, NormalizeMacrosSql } = await import("kazamap-shared/ingest/normalize")
const { AddressInMunicipality } = await import("kazamap-shared/ingest/srid")
const { OpenIngestDuckDB } = await import("../../src/manager/ingest/duckdb")
const { RewriteXlsxStylesXml } = await import("../../src/manager/data_export/zip")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

const name = (s: string) => ({ en_US: s })
const manifest = (id: string, kind: "region" | "language") => ({
    id, apiVersion: 1, version: "0.0.1", kind, name: name(id), license: "Apache-2.0",
    ...kind === "region" ? { bbox: [0, 0, 10, 10] } : {},
})

// ------------------------------------------------------------------ without packs: none of them apply

registry.UsePluginModules([])
result["0 no packs"] = {
    reading_key: SearchReadingKey("Abc"),
    is_reading: IsReadingQuery("abc"),
    coordinate_pack_syntax: ParseCoordinateQuery("lat=1;lng=2"),
    coordinate_core: ParseCoordinateQuery("35.5, 139.25"),
    hyphen: NormalizeHyphen("1~2~3"),
}
check("0 without packs the reading key is \"\" and the input is not a reading", SearchReadingKey("Abc") === "" && !IsReadingQuery("abc"))
check("0 without packs the long-sound mark is not applied", NormalizeHyphen("1~2~3") === "1~2~3")

// ------------------------------------------------------------------ synthetic packs

// Region pack zr, language pack zl of the same bundle (the ja_jp and jp relation), and language pack zm outside the bundle (later)
const zl = {
    manifest: manifest("zl", "language"), dir: "zz/zl", bundle: "zz",
    pack: {
        reading: {
            // Lower-cases and removes spaces. A value starting with "!" returns a key that is not a string (the core turns it into "").
            key: (s: string) => s.startsWith("!") ? (42 as unknown as string) : s.toLowerCase().replace(/\s+/g, ""),
            isReading: (s: string) => /^[a-z ]+$/.test(s),
        },
        parseCoordinate: (raw: string) => {
            const m = /^lat=(.+);lng=(.+)$/.exec(raw)
            if (!m) { return null }
            return { lat: Number(m[1]), lng: Number(m[2]) }
        },
        words: { digitDashes: ["~", "]", "^", "\\"], addressVariants: [["k", "K", "q"]] },
        encodings: ["zl-enc"],
        texts: {
            // datetime contains quotes and angle brackets (they would break an XML attribute, so it falls back to the core format)
            zz_ZZ: { xlsxDates: { date: "yyyy/mm/dd", datetime: 'yyyy"<b>"', datetime_ms: "yyyy/mm/dd hh:mm:ss.000" } },
            // Not applied to an English destination (an en_US user does not get the en_ZZ translation)
            en_ZZ: { xlsxDates: { date: "dd.mm.yyyy" } },
        },
    },
}
const zr = { manifest: manifest("zr", "region"), dir: "zz/zr", bundle: "zz", pack: { encodings: ["zr-enc"] } }
const zm = {
    manifest: manifest("zm", "language"), dir: "zm",
    pack: {
        // The reading of the later pack is not used (only the earlier zl)
        reading: { key: () => "ZM", isReading: () => true },
        // Read only what zl could not read
        parseCoordinate: (raw: string) => raw === "zm-point" ? { lat: 1.0000000004, lng: 2 } : null,
    },
}
const load = registry.UsePluginModules([zr, zl, zm] as never)
result["1 loading failures"] = load.failures.map(f => f.error)
check("1 synthetic packs load", load.failures.length === 0)

// ------------------------------------------------------------------ reading

result["2 reading"] = {
    key: SearchReadingKey("Shin Juku"),
    key_empty: SearchReadingKey(""),
    key_not_string: SearchReadingKey("!x"),
    is_reading: IsReadingQuery("shinjuku"),
    is_reading_not: IsReadingQuery("新宿"),
}
check("2 only the first pack's reading is used (the later zm is not)", SearchReadingKey("Shin Juku") === "shinjuku")
check("2 a non-string key gives \"\"", SearchReadingKey("!x") === "")

// ------------------------------------------------------------------ coordinates

result["3 coordinates"] = {
    pack: ParseCoordinateQuery("lat=35.6812345678912;lng=139.7671"),
    out_of_range_lat: ParseCoordinateQuery("lat=91;lng=0"),
    out_of_range_lng: ParseCoordinateQuery("lat=0;lng=-181"),
    not_finite: ParseCoordinateQuery("lat=NaN;lng=1"),
    infinite: ParseCoordinateQuery("lat=Infinity;lng=1"),
    next_pack: ParseCoordinateQuery("zm-point"),
    core: ParseCoordinateQuery("35.5, 139.25"),
}
check("3 a pack's parsing is rounded to 1e-9 degrees", JSON.stringify(ParseCoordinateQuery("lat=35.6812345678912;lng=139.7671")) === JSON.stringify({ lng: 139.7671, lat: 35.681234568 }))
check("3 out-of-range and non-finite values are dropped", [ParseCoordinateQuery("lat=91;lng=0"), ParseCoordinateQuery("lat=0;lng=-181"), ParseCoordinateQuery("lat=NaN;lng=1"), ParseCoordinateQuery("lat=Infinity;lng=1")].every(r => r === null))
check("3 if the first pack gives null, the next pack is used", JSON.stringify(ParseCoordinateQuery("zm-point")) === JSON.stringify({ lng: 2, lat: 1 }))
check("3 if no pack can read it, the core parsing is used", JSON.stringify(ParseCoordinateQuery("35.5, 139.25")) === JSON.stringify({ lng: 139.25, lat: 35.5 }))

// ------------------------------------------------------------------ long vowel marks between digits (JS and DuckDB)

const HYPHEN_INPUTS = ["1~2~3", "1]2", "1^2", "1\\2", "a~b", "1~a", "１~２", "~1~"]
const { instance, connection: duck } = await OpenIngestDuckDB()
for (const sql of NormalizeMacrosSql()) { await duck.run(sql) }
const duckHyphen = async (s: string) =>
    ((await duck.runAndReadAll(`SELECT kz_hyphen($1) AS v`, [s])).getRowObjectsJS()[0] as { v: string }).v
const hyphen: Record<string, { js: string, duckdb: string }> = {}
for (const s of HYPHEN_INPUTS) { hyphen[s] = { js: NormalizeHyphen(s), duckdb: await duckHyphen(s) } }
result["4 long-sound mark between digits"] = hyphen
check("4 JS and DuckDB agree", Object.values(hyphen).every(h => h.js === h.duckdb))
check("4 only when between digits (overlapping matches too)", hyphen["1~2~3"].js === "1-2-3" && hyphen["a~b"].js === "a~b" && hyphen["1~a"].js === "1~a")
check("4 special characters of a character class are escaped and applied", hyphen["1]2"].js === "1-2" && hyphen["1^2"].js === "1-2" && hyphen["1\\2"].js === "1-2")

// ------------------------------------------------------------------ address variants

const municipality = { municipality_name: "Kita", ward_name: null }
result["5 address variants"] = {
    same: AddressInMunicipality("qita 1-2", municipality),
    upper: AddressInMunicipality("KITA 1-2", municipality),
    other: AddressInMunicipality("Mita 1-2", municipality),
}
check("5 characters in the same group are treated as equal", AddressInMunicipality("qita 1-2", municipality) && !AddressInMunicipality("Mita 1-2", municipality))

// ------------------------------------------------------------------ not narrowed by the enabled regions (same as translations)

registry.UseActiveRegions(() => ["none"])
result["6 when a region is disabled"] = {
    reading_key: SearchReadingKey("Shin Juku"),
    coordinate: ParseCoordinateQuery("lat=1;lng=2"),
    hyphen: NormalizeHyphen("1~2"),
    address: AddressInMunicipality("qita", municipality),
    encodings: registry.RegionEncodings(),
}
check("6 reading, coordinates, long-sound mark and address variants are not narrowed by region",
    SearchReadingKey("Shin Juku") === "shinjuku" && ParseCoordinateQuery("lat=1;lng=2") !== null && NormalizeHyphen("1~2") === "1-2" && AddressInMunicipality("qita", municipality))
check("6 encodings stay narrowed by region (disabling a region in the same group also hides the zl ones)", !registry.RegionEncodings().includes("zl-enc") && !registry.RegionEncodings().includes("zr-enc"))
registry.UseActiveRegions(() => null)

// ------------------------------------------------------------------ api translations (texts)

const XLSX_STYLES = '<numFmt formatCode="dd/mm/yy" numFmtId="165"/><numFmt formatCode="dd/mm/yyyy\\ hh:mm:ss" numFmtId="166"/><numFmt formatCode="dd/mm/yyyy\\ hh:mm:ss.000" numFmtId="167"/>'
const xlsx = {
    zz_ZZ: RewriteXlsxStylesXml(XLSX_STYLES, "zz_ZZ" as never),
    // Only the language matches (zz_YY -> zz_ZZ)
    zz_YY: RewriteXlsxStylesXml(XLSX_STYLES, "zz_YY" as never),
    en_US: RewriteXlsxStylesXml(XLSX_STYLES, "en_US" as never),
    en_ZZ: RewriteXlsxStylesXml(XLSX_STYLES, "en_ZZ" as never),
}
result["7 api translations"] = {
    xlsx,
    has_text_locale: Object.fromEntries(["zz_ZZ", "zz_YY", "en_US", "en_GB", "fr_FR"].map(l => [l, registry.HasTextLocale(l)])),
}
check("7 xlsx: the pack's format is used; a format that cannot go into XML falls back to the core format", xlsx.zz_ZZ.xml.includes('formatCode="yyyy/mm/dd"') && !xlsx.zz_ZZ.xml.includes("<b>") && xlsx.zz_ZZ.xml.includes('formatCode="yyyy-mm-dd\\ hh:mm:ss"'))
check("7 xlsx: a translation matching only the language is used too", xlsx.zz_YY.xml === xlsx.zz_ZZ.xml)
check("7 xlsx: for English the core format is used, not the pack's English translation", !xlsx.en_US.xml.includes("dd.mm.yyyy") && xlsx.en_US.xml.includes('formatCode="yyyy-mm-dd"'))
check("7 languages with translations: English always exists; a language without translations does not", registry.HasTextLocale("en_GB") && registry.HasTextLocale("zz_YY") && !registry.HasTextLocale("fr_FR"))

duck.closeSync()
instance.closeSync()

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
