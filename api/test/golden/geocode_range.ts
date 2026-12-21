// Golden test for the geocoder level kind "address range interpolation" (point: "range"). Runs in builds without packs too.
// Rebuilds the registry with a synthetic pack (zr) instead of the built-in packs, and checks small reference tables (1 row = one side of a line):
// - side (L is left of the drawing direction: north for an eastward line), odd/even, from > to, from = to, out of range, non-numeric number -> falls back to the coarser level (ZIP point)
// - overlapping ranges: the narrower one first; a single MultiLineString
// - number prefix (33-01 in Queens) splits the level in two (with prefix: match; without: absent in where, and columns that have values only without a prefix)
// - the offset distance really works in meters; same point for reference data whose SRID is not lon/lat (3857) and for lon/lat that is not 4326 (4269, used as geography as is)
// - side and parity values are case-insensitive
// - a geocoder without a dictionary (createParser is called with an empty row)
// - reference data whose range column is not an integer or whose geometry is not a line gives reference_invalid
// - matched addresses carry reference columns (address { column }: interpolation, centroid, point in area; empty columns give an empty string) and fields emptied by parsing (missingHints).
//   A missing column role or a master level { column } is rejected by the pack check.
// - point in area (point: surface; inside even for a U-shaped area whose centroid is outside) and region master levels (synthetic zs.area put into region_masters
//   and read by PrepareGeocodeMasters): only versions valid today and levels that are read; the point SRID is the imported reference data's (converted to 4269 for 4269);
//   works with masters alone when no reference data is imported (4326); a required master that was not copied gives reference_not_found
//
//   cd api && npx tsx test/golden/geocode_range.ts
//
// Creates and drops schema golden_gr (no roles are created; the sample matching GeocodeSamples is called on a superuser connection). Rows of zs.area are put into region_masters and removed.

import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "geocode_range.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

const table = (name: string) => ({ schema: "golden_gr", table: name })
setupConfig({
    import: {
        reference: {
            "zr.range": table("range"), "zr.zip": table("zip"),
            "zn.range": table("range"), "zn.zip": table("zip"),
            "z0.range": table("range"), "z0.zip": table("zip"),
            "zm.range": table("range_m"), "zm.zip": table("zip_m"),
            "zg.range": table("range_g"), "zg.zip": table("zip_g"),
            "zt.range": table("range_text"), "zt.zip": table("zip"),
            "zp.range": table("range_poly"), "zp.zip": table("zip"),
            "zs.range": table("range"), "zs.poly": table("zip_poly"),
            "zsg.range": table("range_g"), "zsg.poly": table("zip_poly_g"),
        },
    },
})

const registry = await import("kazamap-shared/plugin/registry")
const { GeocodeSamples, PrepareGeocodeMasters, ResolveGeocodeReferences } = await import("../../src/manager/ingest/geocode")

// ------------------------------------------------------------------ synthetic pack

const label = (s: string) => ({ en_US: s })
const rangeColumns = { street: "street", zip: "zip", prefix: "hn_prefix", from: "hn_from", to: "hn_to", parity: "parity", side: "side", geometry: "geom" }
/** Reference data that also has a column for the original name (zn; address { column }) */
const namedColumns = { ...rangeColumns, name: "name" }
/** "33-05 MAIN ST|10001" -> prefix, number, number when there is no prefix, street name, ZIP (rules only; the US parsing is separate) */
const parse = (address: string) => {
    const m = /^(?:(\d+)-)?(\S+) ([^|]+)\|(\d{5})$/.exec(address.trim())
    return m ? { prefix: m[1] ?? null, number: m[2], number_plain: m[1] ? null : m[2], street: m[3], zip: m[4] } : {}
}
const pack = (ns: string, offset: number, named = false) => ({
    manifest: { id: ns, apiVersion: 1, version: "0.0.1", name: label(ns), license: "Apache-2.0" },
    pack: {
        references: [
            { id: `${ns}.zip`, label: label("zip"), use: "geocode", columns: { zip: "zip", geometry: "geom" } },
            { id: `${ns}.range`, label: label("range"), use: "geocode", columns: named ? namedColumns : rangeColumns },
        ],
        geocoders: [{
            id: `${ns}.geo`, label: label("geo"),
            ...(named ? { missingHints: [{ field: "zip", hint: label("no zip") }] } : {}),
            levels: [
                { id: `${ns}.zip`, rank: "admin2", label: label("zip") },
                ...(named ? [{ id: `${ns}.street`, rank: "street", label: label("street") }] : []),
                { id: `${ns}.address`, rank: "address", label: label("address") },
            ],
            references: [{ kind: `${ns}.zip`, required: true }, { kind: `${ns}.range`, required: false }],
            fields: ["prefix", "number", "number_plain", "street", "zip"],
            createParser: (base: unknown[]) => {
                if (base.length !== 0) { throw new Error("no dictionary: createParser gets no rows") }
                return { partitions: () => [], hasPartition: () => true, addPartition: () => undefined, parse }
            },
            steps: [
                {
                    level: `${ns}.address`, reference: `${ns}.range`, match: [["zip", "zip"], ["street", "street"], ["prefix", "prefix"]], point: "range",
                    range: { number: "number", from: "from", to: "to", parity: "parity", side: "side", offset },
                    address: [{ field: "prefix" }, "-", { field: "number" }, " ", named ? { column: "name" } : { field: "street" }, " ", { field: "zip" }],
                },
                {
                    level: `${ns}.address`, reference: `${ns}.range`, match: [["zip", "zip"], ["street", "street"]], where: { absent: ["prefix"] }, point: "range",
                    range: { number: "number_plain", from: "from", to: "to", parity: "parity", side: "side", offset },
                    address: [{ field: "number" }, " ", named ? { column: "name" } : { field: "street" }, " ", { field: "zip" }],
                },
                ...(named ? [{ level: `${ns}.street`, reference: `${ns}.range`, match: [["zip", "zip"], ["street", "street"]], point: "centroid", address: [{ column: "name" }, " ", { field: "zip" }] }] : []),
                { level: `${ns}.zip`, reference: `${ns}.zip`, match: [["zip", "zip"]], point: "first", address: [{ field: "zip" }] },
            ],
        }],
    },
})
/** "105 MAIN ST|10001|DC" -> number, street name, ZIP, state (master and point-in-area levels) */
const parseS = (address: string) => {
    const m = /^(\S+) ([^|]+)\|(\d{5})\|([A-Z]{2})$/.exec(address.trim())
    return m ? { number: m[1], street: m[2], zip: m[3], state: m[4] } : {}
}
/** Geocoder starting with a region master (state of zs.area), address ranges and ZIP areas (polygons). zs owns the master; zsg and zsx use it too. */
const packS = (ns: string) => ({
    manifest: { id: ns, apiVersion: 1, version: "0.0.1", name: label(ns), license: "Apache-2.0" },
    pack: {
        references: [
            { id: `${ns}.poly`, label: label("poly"), use: "geocode", columns: { zip: "zip", name: "name", geometry: "geom" } },
            { id: `${ns}.range`, label: label("range"), use: "geocode", columns: rangeColumns },
        ],
        ...(ns === "zs" ? {
            masters: [{
                id: "zs.area", label: label("area"), levels: [{ id: "state", label: label("state") }, { id: "county", label: label("county") }],
                file: "data/masters/zs_area.jsonl", source: { name: label("zs"), license: "CC0", attribution: "zs", asOf: "2020-01-01" },
            }],
        } : {}),
        geocoders: [{
            id: `${ns}.geo`, label: label("geo"),
            levels: [{ id: `${ns}.state`, rank: "admin1", label: label("state") }, { id: `${ns}.zip`, rank: "locality", label: label("zip") }, { id: `${ns}.address`, rank: "address", label: label("address") }],
            references: [{ master: "zs.area", levels: ["state"], required: true }, { kind: `${ns}.range`, required: false }, { kind: `${ns}.poly`, required: false }],
            fields: ["number", "street", "zip", "state"],
            createParser: () => ({ partitions: () => [], hasPartition: () => true, addPartition: () => undefined, parse: parseS }),
            steps: [
                {
                    level: `${ns}.address`, reference: `${ns}.range`, match: [["zip", "zip"], ["street", "street"]], where: { absent: ["prefix"] }, point: "range",
                    range: { number: "number", from: "from", to: "to", parity: "parity", side: "side", offset: 15 },
                    address: [{ field: "number" }, " ", { field: "street" }, " ", { field: "zip" }],
                },
                { level: `${ns}.zip`, reference: `${ns}.poly`, match: [["zip", "zip"]], point: "surface", address: [{ column: "name" }, " ", { field: "zip" }] },
                { level: `${ns}.state`, reference: "zs.area", match: [["state", "extra.usps"]], point: "first", address: [{ field: "state" }] },
            ],
        }],
    },
})
/** Packs rejected by the check: reference data lacks the role for address { column }, or a master level { column } */
const badColumn = (ns: string, master: boolean) => {
    const p = packS(ns) as ReturnType<typeof packS> & { pack: { geocoders: { steps: { address: unknown[] }[] }[] } }
    const steps = p.pack.geocoders[0].steps
    steps[master ? 2 : 1].address = [{ column: master ? "code" : "nope" }]
    return p
}
const loaded = registry.UsePluginModules([pack("zr", 15), pack("zm", 15), pack("zt", 15), pack("zp", 15), pack("z0", 0), pack("zg", 15), pack("zn", 15, true), packS("zs"), packS("zsg"), packS("zsx"),
    badColumn("zbc", false), badColumn("zbm", true)] as never)
result["loading"] = { packs: loaded.packs.map(p => p.manifest.id), failures: loaded.failures }
check("all packs load", loaded.packs.length === 10 && loaded.failures.length === 2)
check("address { column } needs a role of the reference and no master step", JSON.stringify(loaded.failures).includes("zbc") && JSON.stringify(loaded.failures).includes("zbm"))

// ------------------------------------------------------------------ reference data

// Eastward line (around DC; 0.001 degrees of longitude is about 86.6 m). y0 is shifted north per line.
const X0 = -77.0, Y0 = 38.9
const line = (dy: number, reverse = false) => {
    const pts = [[X0, Y0 + dy], [X0 + 0.001, Y0 + dy]]
    return `LINESTRING(${(reverse ? pts.reverse() : pts).map(p => p.join(" ")).join(", ")})`
}
type Side = [street: string, prefix: string | null, from: number, to: number, parity: string | null, side: string, wkt: string]
const SIDES: Side[] = [
    // MAIN ST: left (north) is odd 101-199, right (south) is even 100-198
    ["MAIN ST", null, 101, 199, "O", "L", line(0)],
    ["MAIN ST", "", 100, 198, "E", "R", line(0)],
    // Numbers with a prefix (33-01 to 33-49; a separate scheme from 1-49 without prefix)
    ["MAIN ST", "33", 1, 49, "O", "L", line(0.002)],
    // OAK ST: from > to (199 -> 101 is against the line direction)
    ["OAK ST", null, 199, 101, "O", "L", line(0.004)],
    // ELM ST: from = to (middle of the line)
    ["ELM ST", null, 50, 50, "E", "R", line(0.006)],
    // PINE ST: overlapping ranges (B is 2-98, narrow E is 10-20; 12 falls in the narrow one = a different line). Parity B also matches odd numbers.
    ["PINE ST", null, 2, 98, "B", "R", line(0.008)],
    ["PINE ST", null, 10, 20, "E", "R", line(0.010)],
    // BIRCH ST: a single MultiLineString; parity column is empty
    ["BIRCH ST", null, 1, 99, null, "L", `MULTILINESTRING((${X0} ${Y0 + 0.012}, ${X0 + 0.001} ${Y0 + 0.012}))`],
    // CEDAR ST: side values are not L or R (no offset)
    ["CEDAR ST", null, 1, 99, "O", "X", line(0.014)],
    // ASH ST: side and parity are lower case (l, o)
    ["ASH ST", null, 1, 99, "o", "l", line(0.018)],
    // DOT ST: zero-length line (ST_LineMerge does not make a line, so it is not used)
    ["DOT ST", null, 1, 99, "O", "L", `LINESTRING(${X0} ${Y0 + 0.016}, ${X0} ${Y0 + 0.016})`],
]
const ZIP_POINT = `POINT(${X0 - 0.01} ${Y0 - 0.01})`
/** U-shaped area (the centroid is in the notch = outside the area). 0.001-degree grid, (0 0) to (3 3), the notch is x 1-2, y 1-3 */
const U_POLYGON = `POLYGON((${[[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3], [0, 0]].map(([x, y]) => `${X0 - 0.01 + x * 0.001} ${Y0 - 0.01 + y * 0.001}`).join(", ")}))`
/** Representative point of state DC in master zs.area */
const DC_POINT: [number, number] = [-77.02, 38.91]

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const postgis = (await admin.query("SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'")).rows[0].nspname as string
const P = pg.escapeIdentifier(postgis)
const sideValues = SIDES.map(s => `(${s.slice(0, 6).map(v => v === null ? "NULL" : typeof v === "number" ? String(v) : pg.escapeLiteral(v)).join(", ")}, ${P}.st_geomfromtext(${pg.escapeLiteral(s[6])}, 4326))`).join(",\n")
await admin.query(`DROP SCHEMA IF EXISTS golden_gr CASCADE;
CREATE SCHEMA golden_gr;
CREATE TABLE golden_gr.range (street text, zip text DEFAULT '10001', hn_prefix text, hn_from integer, hn_to integer, parity text, side text, geom ${P}.geometry(Geometry, 4326));
INSERT INTO golden_gr.range (street, hn_prefix, hn_from, hn_to, parity, side, geom) VALUES ${sideValues};
ALTER TABLE golden_gr.range ADD COLUMN name text;
UPDATE golden_gr.range SET name = pg_catalog.initcap(street) WHERE street <> 'CEDAR ST';
CREATE TABLE golden_gr.zip (zip text, geom ${P}.geometry(Point, 4326));
INSERT INTO golden_gr.zip VALUES ('10001', ${P}.st_geomfromtext('${ZIP_POINT}', 4326));
CREATE TABLE golden_gr.range_m AS SELECT street, zip, hn_prefix, hn_from, hn_to, parity, side, ${P}.st_transform(geom, 3857)::${P}.geometry(Geometry, 3857) AS geom FROM golden_gr.range;
CREATE TABLE golden_gr.range_g AS SELECT street, zip, hn_prefix, hn_from, hn_to, parity, side, ${P}.st_transform(geom, 4269)::${P}.geometry(Geometry, 4269) AS geom FROM golden_gr.range;
CREATE TABLE golden_gr.zip_g AS SELECT zip, ${P}.st_transform(geom, 4269)::${P}.geometry(Point, 4269) AS geom FROM golden_gr.zip;
CREATE TABLE golden_gr.zip_m AS SELECT zip, ${P}.st_transform(geom, 3857)::${P}.geometry(Point, 3857) AS geom FROM golden_gr.zip;
CREATE TABLE golden_gr.range_text AS SELECT street, zip, hn_prefix, hn_from::text AS hn_from, hn_to, parity, side, geom FROM golden_gr.range;
CREATE TABLE golden_gr.range_poly AS SELECT street, zip, hn_prefix, hn_from, hn_to, parity, side, ${P}.st_buffer(geom, 0.0001)::${P}.geometry(Polygon, 4326) AS geom FROM golden_gr.range;
CREATE TABLE golden_gr.zip_poly (zip text, name text, geom ${P}.geometry(MultiPolygon, 4326));
INSERT INTO golden_gr.zip_poly VALUES ('10001', 'Uptown', ${P}.st_multi(${P}.st_geomfromtext('${U_POLYGON}', 4326)));
CREATE TABLE golden_gr.zip_poly_g AS SELECT zip, name, ${P}.st_transform(geom, 4269)::${P}.geometry(MultiPolygon, 4269) AS geom FROM golden_gr.zip_poly;`)

// ------------------------------------------------------------------ matching

const ADDRESSES = [
    "105 MAIN ST|10001",    // left, odd
    "104 MAIN ST|10001",    // right, even
    "101 MAIN ST|10001",    // end of range (line start)
    "199 MAIN ST|10001",    // end of range (line end)
    "301 MAIN ST|10001",    // out of range -> ZIP
    "12A MAIN ST|10001",    // non-numeric number -> ZIP
    "33-05 MAIN ST|10001",  // with prefix
    "5 MAIN ST|10001",      // 5 without a prefix does not match the range of prefix 33 -> ZIP
    "33-150 MAIN ST|10001", // with prefix, out of range -> ZIP
    "33-105 MAIN ST|10001", // with prefix, number exists only in the no-prefix range (101-199) -> not matched to the no-prefix level, so ZIP
    "105 OAK ST|10001",     // from > to (105 of 199 -> 101 is near the end)
    "50 ELM ST|10001",      // from = to
    "12 PINE ST|10001",     // overlap -> the narrower one
    "13 PINE ST|10001",     // B also matches odd
    "50 BIRCH ST|10001",    // MultiLineString, parity column empty
    "51 CEDAR ST|10001",    // side values are not L or R -> on the line
    "51 DOT ST|10001",      // zero-length line -> ZIP
    "51 ASH ST|10001",      // lower case l, o -> shifted left
    "52 ASH ST|10001",      // even number in the range of lower case o -> ZIP
    "105 MAIN ST|99999",    // different ZIP -> matches no level
]
const samples = async (geocoder: string) => {
    const def = registry.GeocoderOf(geocoder)!
    const rows = await GeocodeSamples(admin as never, postgis, def, ADDRESSES)
    return Object.fromEntries(ADDRESSES.map((a, i) => [a, rows[i]]))
}
const zr = await samples("zr.geo")
result["matching (15 m)"] = zr
const z0 = await samples("z0.geo")
result["matching (0 m)"] = z0
const zm = await samples("zm.geo")
const zg = await samples("zg.geo")
const zn = await samples("zn.geo")
result["matching (column with the original name)"] = zn

const pt = (r: Record<string, { point: [number, number] | null, level: string | null }>, a: string) => r[a].point!
const levelOf = (r: Record<string, { level: string | null }>, a: string) => r[a].level
check("left odd is north of the line", pt(zr, "105 MAIN ST|10001")[1] > Y0 && levelOf(zr, "105 MAIN ST|10001") === "zr.address")
check("right even is south of the line", pt(zr, "104 MAIN ST|10001")[1] < Y0)
check("from end is at the start, to end is at the end", Math.abs(pt(z0, "101 MAIN ST|10001")[0] - X0) < 1e-9 && Math.abs(pt(z0, "199 MAIN ST|10001")[0] - (X0 + 0.001)) < 1e-9)
check("t = (n - from) / (to - from)", Math.abs(pt(z0, "105 MAIN ST|10001")[0] - (X0 + 0.001 * 4 / 98)) < 1e-7)
check("out of range / not a number / a zero-length line fall back to the zip", ["301 MAIN ST|10001", "12A MAIN ST|10001", "5 MAIN ST|10001", "33-150 MAIN ST|10001", "33-105 MAIN ST|10001", "51 DOT ST|10001", "52 ASH ST|10001"].every(a => levelOf(zr, a) === "zr.zip"))
check("prefix uses its own line", Math.abs(pt(z0, "33-05 MAIN ST|10001")[1] - (Y0 + 0.002)) < 1e-9)
check("from > to runs against the line", Math.abs(pt(z0, "105 OAK ST|10001")[0] - (X0 + 0.001 * 94 / 98)) < 1e-7 && pt(zr, "105 OAK ST|10001")[1] > Y0 + 0.004)
check("from = to is the middle", Math.abs(pt(z0, "50 ELM ST|10001")[0] - (X0 + 0.0005)) < 1e-7)
check("overlap: the narrower range wins", Math.abs(pt(z0, "12 PINE ST|10001")[1] - (Y0 + 0.010)) < 1e-9)
check("parity B takes odd numbers", Math.abs(pt(z0, "13 PINE ST|10001")[1] - (Y0 + 0.008)) < 1e-9)
check("a one-part MultiLineString works", levelOf(zr, "50 BIRCH ST|10001") === "zr.address")
check("lowercase l / o work", pt(zr, "51 ASH ST|10001")[1] > Y0 + 0.018 && levelOf(zr, "51 ASH ST|10001") === "zr.address")
check("side other than L/R stays on the line", Math.abs(pt(zr, "51 CEDAR ST|10001")[1] - (Y0 + 0.014)) < 1e-9)
check("no step matches a wrong zip", levelOf(zr, "105 MAIN ST|99999") === "unknown" && zr["105 MAIN ST|99999"].point === null)
check("address { column } takes the matched row", zn["105 MAIN ST|10001"].address === "105 Main St 10001" && zn["33-05 MAIN ST|10001"].address === "33-05 Main St 10001"
    && zn["105 OAK ST|10001"].address === "105 Oak St 10001" && zn["51 CEDAR ST|10001"].address === "51  10001")
check("address { column } on a centroid step", levelOf(zn, "301 MAIN ST|10001") === "zn.street" && zn["301 MAIN ST|10001"].address === "Main St 10001")
check("same points with { column }", ADDRESSES.filter(a => zr[a].level === "zr.address").every(a => zn[a].level === "zn.address" && pt(zn, a)[0] === pt(zr, a)[0] && pt(zn, a)[1] === pt(zr, a)[1]))
const noZip = await GeocodeSamples(admin as never, postgis, registry.GeocoderOf("zn.geo")!, ["105 MAIN ST"])
result["fields left empty by decomposition"] = noZip
check("missing fields of missingHints are returned", JSON.stringify(noZip[0].missing) === JSON.stringify(["zip"]) && zr["105 MAIN ST|10001"].missing === undefined)

// Offset distance (m, geography) and the difference from the 3857 reference data
const pairs = ADDRESSES.filter(a => zr[a].level === "zr.address")
const offsetRows = (await admin.query(`SELECT u.a, round(${P}.st_distance(${P}.st_point(u.x0, u.y0, 4326)::${P}.geography, ${P}.st_point(u.x1, u.y1, 4326)::${P}.geography)::numeric, 2)::float8 AS d
    FROM unnest($1::text[], $2::float8[], $3::float8[], $4::float8[], $5::float8[]) AS u(a, x0, y0, x1, y1)`,
[pairs, pairs.map(a => pt(z0, a)[0]), pairs.map(a => pt(z0, a)[1]), pairs.map(a => pt(zr, a)[0]), pairs.map(a => pt(zr, a)[1])])).rows as { a: string, d: number }[]
const offsets = Object.fromEntries(offsetRows.map(r => [r.a, r.d]))
result["offset distance (m)"] = offsets
check("offset is 15 m (L/R sides)", offsetRows.filter(r => !r.a.includes("CEDAR")).every(r => Math.abs(r.d - 15) < 0.05))
check("offset is 0 m when the side is not L/R", offsets["51 CEDAR ST|10001"] === 0)
const diff3857 = Math.max(...ADDRESSES.filter(a => zr[a].point).map(a => Math.max(Math.abs(pt(zr, a)[0] - pt(zm, a)[0]), Math.abs(pt(zr, a)[1] - pt(zm, a)[1]))))
result["max difference from 3857 (degrees)"] = diff3857 < 1e-6 ? "< 1e-6" : diff3857
check("a projected reference gives the same points", diff3857 < 1e-6 && ADDRESSES.every(a => (zr[a].level === "zr.address") === (zm[a].level === "zm.address")))
const diff4269 = Math.max(...ADDRESSES.filter(a => zr[a].point).map(a => Math.max(Math.abs(pt(zr, a)[0] - pt(zg, a)[0]), Math.abs(pt(zr, a)[1] - pt(zg, a)[1]))))
const geographic = Object.fromEntries(await Promise.all(["zr", "zg", "zm"].map(async ns =>
    [ns, (await ResolveGeocodeReferences(registry.GeocoderOf(`${ns}.geo`)!, null, admin as never)).geographic])))
result["lon/lat detection"] = geographic
check("4326 and 4269 are lon/lat, 3857 is not", geographic.zr === true && geographic.zg === true && geographic.zm === false)
result["max difference from 4269 (degrees)"] = diff4269 < 1e-6 ? "< 1e-6" : diff4269
check("a lon/lat reference other than 4326 gives the same points", diff4269 < 1e-6 && ADDRESSES.every(a => (zr[a].level === "zr.address") === (zg[a].level === "zg.address")))

// ------------------------------------------------------------------ reference data shape

const invalid = async (geocoder: string) => {
    try {
        await samples(geocoder)
        return "ok"
    } catch (e) {
        return `${(e as { reason?: string }).reason ?? (e as Error).name}: ${(e as Error).message}`
    }
}
result["shape of the reference data"] = { range_text: await invalid("zt.geo"), range_poly: await invalid("zp.geo") }
check("text range column is reference_invalid", String((result["shape of the reference data"] as Record<string, string>).range_text).includes("hn_from"))
check("polygon geometry is reference_invalid", String((result["shape of the reference data"] as Record<string, string>).range_poly).includes("lines"))

// ------------------------------------------------------------------ point in area and region masters

// Copy of the masters (DC valid today, VA with an ended version, MD with level county that is not read)
await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.region_masters WHERE master_id = 'zs.area';
DELETE FROM ${SYSTEM_SCHEMA}.region_master_versions WHERE master_id = 'zs.area';
INSERT INTO ${SYSTEM_SCHEMA}.region_masters (master_id, level, code, parent_code, name, valid_from, valid_to, point, extra) VALUES
    ('zs.area', 'state', '11', NULL, '{"en_US": "DC"}', '-infinity', 'infinity', ${P}.st_setsrid(${P}.st_makepoint(${DC_POINT[0]}, ${DC_POINT[1]}), 4326), '{"usps": "DC"}'),
    ('zs.area', 'state', '51', NULL, '{"en_US": "VA"}', '-infinity', '2000-01-01', ${P}.st_setsrid(${P}.st_makepoint(-78, 37), 4326), '{"usps": "VA"}'),
    ('zs.area', 'county', '24001', '11', '{"en_US": "MD"}', '-infinity', 'infinity', ${P}.st_setsrid(${P}.st_makepoint(-76, 39), 4326), '{"usps": "MD"}');
INSERT INTO ${SYSTEM_SCHEMA}.region_master_versions (master_id, pack_id, pack_version, sha256, row_count) VALUES ('zs.area', 'zs', '0.0.1', 'golden', 3);`)
const S_ADDRESSES = [
    "105 MAIN ST|10001|DC", // address range
    "999 MAIN ST|10001|DC", // out of range -> point in the ZIP area
    "105 MAIN ST|99999|DC", // different ZIP -> master state (DC)
    "105 MAIN ST|99999|VA", // state with an ended version -> matches nothing
    "105 MAIN ST|99999|MD", // level not read (county) -> matches nothing
]
const masters = await PrepareGeocodeMasters(registry.GeocoderOf("zs.geo")!, admin as never)
result["reading masters"] = Object.fromEntries([...masters].map(([id, m]) => [id, m]))
check("only today's rows of the levels are read", masters.get("zs.area")?.rows.length === 1 && masters.get("zs.area")?.rows[0].extra.usps === "DC")
const samplesS = async (geocoder: string, m = masters) => {
    const rows = await GeocodeSamples(admin as never, postgis, registry.GeocoderOf(geocoder)!, S_ADDRESSES, m)
    return Object.fromEntries(S_ADDRESSES.map((a, i) => [a, rows[i]]))
}
const zs = await samplesS("zs.geo")
result["points inside areas (master)"] = zs
check("range step still works with a master first", levelOf(zs, "105 MAIN ST|10001|DC") === "zs.address")
const surface = pt(zs, "999 MAIN ST|10001|DC")
const inside = (await admin.query(`SELECT ${P}.st_intersects(geom, ${P}.st_setsrid(${P}.st_makepoint($1, $2), 4326)) AS inside,
    ${P}.st_intersects(geom, ${P}.st_centroid(geom)) AS centroid_inside FROM golden_gr.zip_poly`, surface)).rows[0] as { inside: boolean, centroid_inside: boolean }
result["points inside areas"] = inside
check("surface point is inside even when the centroid is not", levelOf(zs, "999 MAIN ST|10001|DC") === "zs.zip" && inside.inside && !inside.centroid_inside)
check("address { column } on a surface step", zs["999 MAIN ST|10001|DC"].address === "Uptown 10001")
check("master step gives the master point", levelOf(zs, "105 MAIN ST|99999|DC") === "zs.state"
    && Math.abs(pt(zs, "105 MAIN ST|99999|DC")[0] - DC_POINT[0]) < 1e-9 && Math.abs(pt(zs, "105 MAIN ST|99999|DC")[1] - DC_POINT[1]) < 1e-9)
check("ended versions and other levels are not used", ["105 MAIN ST|99999|VA", "105 MAIN ST|99999|MD"].every(a => levelOf(zs, a) === "unknown"))
// 4269 reference data: the point SRID is 4269 (master points are converted to 4269 too). Points converted back to 4326 are the same.
const zsg = await samplesS("zsg.geo")
const refsG = await ResolveGeocodeReferences(registry.GeocoderOf("zsg.geo")!, null, admin as never, masters)
const diffS = Math.max(...S_ADDRESSES.filter(a => zs[a].point).map(a => Math.max(Math.abs(pt(zs, a)[0] - pt(zsg, a)[0]), Math.abs(pt(zs, a)[1] - pt(zsg, a)[1]))))
result["4269 reference data and master"] = { srid: refsG.srid, diff: diffS < 1e-6 ? "< 1e-6" : diffS }
check("the master points take the SRID of the imported references", refsG.srid === 4269 && diffS < 1e-6 && S_ADDRESSES.every(a => zs[a].level?.replace(/^zs\./, "") === zsg[a].level?.replace(/^zsg\./, "")))
// No imported reference data: masters only (4326)
const zsx = await samplesS("zsx.geo")
const refsX = await ResolveGeocodeReferences(registry.GeocoderOf("zsx.geo")!, null, admin as never, masters)
result["master only"] = { srid: refsX.srid, levels: Object.fromEntries(S_ADDRESSES.map(a => [a, zsx[a].level])) }
check("a master alone works without imported references", refsX.srid === 4326 && levelOf(zsx, "105 MAIN ST|10001|DC") === "zsx.state" && levelOf(zsx, "105 MAIN ST|99999|VA") === "unknown")
// A required master that was not copied
let notLoaded = "ok"
try { await samplesS("zs.geo", new Map()) } catch (e) { notLoaded = `${(e as { reason?: string }).reason}: ${(e as Error).message}` }
result["required masters not copied"] = notLoaded
check("a required master that is not loaded is reference_not_found", notLoaded === "reference_not_found: zs.area")
await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.region_masters WHERE master_id = 'zs.area'; DELETE FROM ${SYSTEM_SCHEMA}.region_master_versions WHERE master_id = 'zs.area'`)

await admin.query("DROP SCHEMA golden_gr CASCADE")
await admin.end()

compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[FAIL]", failures.join("\n"))
    process.exit(1)
}
console.info("[OK] geocode_range")
