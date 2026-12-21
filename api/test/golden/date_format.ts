// Golden test for date and time format specs (shared/ingest/date_format.ts). Runs whether or not a pack is present (golden:common).
// No DB (DuckDB only). The era table and the AM/PM words are passed in here (in real use they come from a pack).
//
// - Format parsing (symbols, digits, '...', errors) and DateFormatIssues
// - Per format: match, mismatch and breakdown (digits, a number cut off midway, ranges of month, day, hour and minute, days not in the calendar, era range), whitespace, full-width and dash-like characters, trailing characters
// - Filling in the year (fixed year, the year of the import day), the century of yy, AM/PM, fractional seconds, time zones, the shape per column type
// - Multiple formats (the longest match wins; ties go in the order written) and handling of values that do not match (error, null, today, now, a fixed value)
// - * (skips extra characters in the middle) and E (day of week)
// - MMM and MMMM (month names)
// - Every value gives the same result from JS (apply) and from the DuckDB expression (sql)
//
//   cd api && npx tsx test/golden/date_format.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import type { DateFormatContext, DateFormatSpec } from "kazamap-shared/ingest/date_format"
import type { ImportColumnType } from "kazamap-shared/types/import"
import { compareGolden, packGoldenPath } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
// The long vowel mark between digits (digitDashes) is passed by a language pack, so a build with packs is compared with the pack's expected output
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "date_format.golden.json"))

const { CompileDateFormat, DateFormatBaseOf, DateFormatIssues, ParseDateFormat } = await import("kazamap-shared/ingest/date_format")
const { IngestMacrosSql } = await import("kazamap-shared/ingest/duckdb_types")
const { OpenIngestDuckDB } = await import("../../src/manager/ingest/duckdb")
const { RegionWordsOf } = await import("kazamap-shared/plugin/registry")
/** Whether the build's pack passes the long vowel mark that becomes - only between digits (ja_jp; without it the character stays as it is) */
const PROLONGED_DASH = RegionWordsOf().digitDashes.includes("ー")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const result: Record<string, unknown> = {}

const { connection: conn } = await OpenIngestDuckDB({ allowedDirectories: [] })
for (const sql of IngestMacrosSql()) { await conn.run(sql) }
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`

const ERAS: DateFormatContext["eras"] = [
    { names: ["M", "明", "明治"], start: "1868-01-01" },
    { names: ["T", "大", "大正"], start: "1912-07-30" },
    { names: ["S", "昭", "昭和"], start: "1926-12-25" },
    { names: ["H", "平", "平成"], start: "1989-01-08" },
    { names: ["R", "令", "令和"], start: "2019-05-01" },
]
const CTX: DateFormatContext = {
    base: { today: "2026-10-27", now: "2026-10-27 13:45:06" },
    eras: ERAS,
    ampm: { am: ["午前"], pm: ["午後"] },
    weekdays: ["日", "月", "火", "水", "木", "金", "土"].map(c => [c, `${c}曜`, `${c}曜日`]),
    eraFirstYear: ["元"],
}

const jsSqlMismatches: string[] = []
/** The result of applying spec to values ([value, parsed value, format used]). If JS and SQL differ, it goes to jsSqlMismatches */
const run = async (spec: DateFormatSpec, values: (string | null)[], type: ImportColumnType | null = "timestamp", ctx: DateFormatContext = CTX) => {
    const c = CompileDateFormat(spec, type, ctx)
    const rows: [string | null, string | null, number | null][] = []
    for (const v of values) {
        const m = c.match(v)
        const sql = (await conn.runAndReadAll(`SELECT ${c.sql(v === null ? "NULL" : lit(v))} AS v`)).getRowObjectsJS()[0].v as string | null
        if (sql !== m.value) { jsSqlMismatches.push(`${JSON.stringify(spec.patterns)} ${type} ${JSON.stringify(v)} js=${JSON.stringify(m.value)} sql=${JSON.stringify(sql)}`) }
        rows.push([v, m.value, m.pattern])
    }
    return rows
}
/** Only the value read with one format (null if it does not match) */
const read = async (pattern: string, values: string[], type: ImportColumnType | null = "timestamp", extra: Partial<DateFormatSpec> = {}) =>
    Object.fromEntries((await run({ patterns: [pattern], unmatched: "null", ...extra }, values, type)).map(([v, r]) => [v, r]))

// ------------------------------------------------------------------ 1 Format parsing
const parse = (p: string) => { const r = ParseDateFormat(p); return r.ok ? { tokens: r.tokens, info: r.info } : { issue: r.issue } }
const parsed = {
    ymd: parse("yyyy/MM/dd"),
    era: parse("ggge年M月d日"),
    quoted: parse("yyyy-MM-dd'T'HH:mm:ss"),
    quote_char: parse("h 'o''clock' a"),
    full_width: parse("ｙｙｙｙ－ＭＭ－ｄｄ"),
    prolonged: parse("yyyyーMーd"),
    prolonged_text: parse("d日ー"),
    unknown: parse("yyyy/MM/dd Q"),
    bad_count: parse("yyy/M/d"),
    bad_month: parse("yyyy MMMMM d"),
    unclosed: parse("yyyy'年"),
    duplicate: parse("yyyy/M/d M"),
    h_and_H: parse("H:h"),
    y_and_era: parse("yyyy ge"),
    era_alone: parse("g.M.d"),
    ampm_alone: parse("yyyy/M/d a"),
    no_symbol: parse("年月日"),
    minute_only: parse("m分"),
}
result["1 format parsing"] = parsed
check("1 T inside '...' is a literal", same((parsed.quoted as { tokens: unknown[] }).tokens[5], { kind: "literal", text: "T" }))
check("1 '' is a single '", same((parsed.quote_char as { tokens: unknown[] }).tokens[1], { kind: "literal", text: " o'clock " }))
check("1 full-width characters and hyphen variants are normalized", same((parsed.full_width as { tokens: unknown[] }).tokens, (parse("yyyy-MM-dd") as { tokens: unknown[] }).tokens))
check("1 ー between digits is - (only when the pack has digitDashes)", PROLONGED_DASH === same((parsed.prolonged as { tokens: unknown[] }).tokens, (parse("yyyy-M-d") as { tokens: unknown[] }).tokens))
check("1 ー not between digits is kept", same((parsed.prolonged_text as { tokens: unknown[] }).tokens[1], { kind: "literal", text: "日ー" }))
check("1 errors", same(
    [parsed.unknown, parsed.bad_count, parsed.bad_month, parsed.unclosed, parsed.duplicate, parsed.h_and_H, parsed.y_and_era, parsed.era_alone, parsed.ampm_alone, parsed.no_symbol]
        .map(p => (p as { issue?: { code: string } }).issue?.code),
    ["unknown_symbol", "bad_count", "bad_count", "unclosed_quote", "duplicate_symbol", "conflict_symbol", "conflict_symbol", "era_needs_both", "ampm_needs_hour", "no_symbol"]))
check("1 a minutes-only format is a time (no hour)", same((parsed.minute_only as { info: object }).info, { hasYear: false, hasDate: false, hasHour: false, hasTime: true, hasTimeZone: false, hasEra: false }))

// ------------------------------------------------------------------ 2 Validation (DateFormatIssues)
const issues = {
    ok: DateFormatIssues({ patterns: ["yyyy/M/d"] }, { eras: false }),
    none: DateFormatIssues({ patterns: [] }, { eras: false }),
    many: DateFormatIssues({ patterns: Array(9).fill("yyyy/M/d") }, { eras: false }),
    no_year: DateFormatIssues({ patterns: ["yyyy/M/d", "M月d日"] }, { eras: false }),
    with_year: DateFormatIssues({ patterns: ["M月d日"], year: "import" }, { eras: false }),
    no_eras: DateFormatIssues({ patterns: ["ge.M.d"] }, { eras: false }),
    eras: DateFormatIssues({ patterns: ["ge.M.d"] }, { eras: true }),
    time_no_hour: DateFormatIssues({ patterns: ["yyyy/M/d", "H:mm"] }, { eras: false, type: "time" }),
    today_on_time: DateFormatIssues({ patterns: ["H:mm"], unmatched: "today" }, { eras: false, type: "time" }),
    now_on_time: DateFormatIssues({ patterns: ["H:mm"], unmatched: "now" }, { eras: false, type: "time" }),
    bad: DateFormatIssues({ patterns: ["yyyy/M/d", "yyyy/M/d Q"] }, { eras: false }),
}
result["2 validation"] = issues
check("2 no errors gives empty", issues.ok.length === 0 && issues.with_year.length === 0 && issues.eras.length === 0 && issues.now_on_time.length === 0)
check("2 position and kind of errors", same(
    [issues.none, issues.many, issues.no_year, issues.no_eras, issues.time_no_hour, issues.today_on_time, issues.bad].map(x => x.map(i => `${i.code}@${i.pattern ?? ""}`)),
    [["no_patterns@"], ["too_many_patterns@"], ["year_required@1"], ["eras_required@0"], ["time_needs_hour@0"], ["today_on_time@"], ["unknown_symbol@1"]]))

// ------------------------------------------------------------------ 3 Gregorian year, month, day
const ymd = {
    slash: await read("yyyy/M/d", ["2023/4/1", "2023/04/01", "2023 / 4 / 1", "2023/4/1(土)", "2023/4/1 10:30", "2023/4/123", "(土)2023/4/1",
        "２０２３／４／１", "2023/13/1", "2023/2/29", "2024/2/29", "2023/4/31", "2023/0/1", "23/4/1", "12023/4/1"], "date"),
    hyphen: await read("yyyy-MM-dd", ["2023-04-01", "2023-4-1", "2023−4−1", "2023－4－1", "2023‐4‐1", "2023ー4ー1", "2023/04/01"], "date"),
    hyphen_written: await read("yyyy－MM－dd", ["2023-04-01", "2023−04−01"], "date"),
    compact: await read("yyyyMMdd", ["20230401", "2023041", "202304011", "20230401x", "20231301", " 20230401 "], "date"),
    kanji: await read("yyyy年M月d日", ["2023年4月1日", "2023年 4月 1日", "2023 年 4 月 1 日", "2023年04月01日(土)", "二〇二三年四月一日", "2023年4月1", "2023年4月1日頃"], "date"),
    year_month: await read("yyyy年M月", ["2023年4月", "2023年13月"], "date"),
    space: await read("yyyy M d", ["2023 4 1", "2023   4  1", "202341"], "date"),
}
result["3 Gregorian year-month-day"] = ymd
check("3 with separators, MM accepts 1 to 2 digits and spaces; trailing characters are ignored", ymd.slash["2023/4/1"] === "2023-04-01" && ymd.slash["2023 / 4 / 1"] === "2023-04-01"
    && ymd.slash["2023/4/1(土)"] === "2023-04-01" && ymd.slash["2023/4/1 10:30"] === "2023-04-01" && ymd.hyphen["2023-4-1"] === "2023-04-01")
check("3 no cut in the middle of digits; leading characters do not match", ymd.slash["2023/4/123"] === null && ymd.slash["(土)2023/4/1"] === null && ymd.slash["12023/4/1"] === null)
check("3 full-width and hyphen variants are normalized in both values and formats", ymd.slash["２０２３／４／１"] === "2023-04-01"
    && ["2023−4−1", "2023－4－1", "2023‐4‐1"].every(v => ymd.hyphen[v] === "2023-04-01") && (ymd.hyphen["2023ー4ー1"] === "2023-04-01") === PROLONGED_DASH && ymd.hyphen_written["2023-04-01"] === "2023-04-01")
check("3 out-of-range and non-calendar days fail", ["2023/13/1", "2023/2/29", "2023/4/31", "2023/0/1"].every(v => ymd.slash[v] === null) && ymd.slash["2024/2/29"] === "2024-02-29")
check("3 a run without separators is cut by digit count", ymd.compact["20230401"] === "2023-04-01" && ymd.compact["2023041"] === null && ymd.compact["202304011"] === null
    && ymd.compact["20230401x"] === "2023-04-01" && ymd.compact[" 20230401 "] === "2023-04-01")
check("3 kanji numerals are not read", ymd.kanji["二〇二三年四月一日"] === null && ymd.kanji["2023 年 4 月 1 日"] === "2023-04-01" && ymd.kanji["2023年4月1"] === null)
check("3 format whitespace between numbers means one or more", ymd.space["2023   4  1"] === "2023-04-01" && ymd.space["202341"] === null)
check("3 a format without a day gives the 1st", ymd.year_month["2023年4月"] === "2023-04-01")

// ------------------------------------------------------------------ 4 Filling in the year, century of yy
const years = {
    fixed: await read("M月d日", ["4月1日", "2月29日", "12月31日"], "date", { year: 2024 }),
    fixed_non_leap: await read("M月d日", ["2月29日"], "date", { year: 2023 }),
    import: await read("M月d日", ["4月1日", "2月29日"], "date", { year: "import" }),
    yy: await read("yy年M月d日", ["26年4月1日", "27年4月1日", "00年1月1日", "99年1月1日", "5年4月1日"], "date"),
    yy_compact: await read("yyMMdd", ["260401", "990101"], "date"),
}
result["4 filling in the year"] = years
check("4 fixed year and the year of the import date", years.fixed["4月1日"] === "2024-04-01" && years.fixed["2月29日"] === "2024-02-29" && years.fixed_non_leap["2月29日"] === null
    && years.import["4月1日"] === "2026-04-01" && years.import["2月29日"] === null)
check("4 yy is within the past 100 years (in 2026: 26 -> 2026, 27 -> 1927)", years.yy["26年4月1日"] === "2026-04-01" && years.yy["27年4月1日"] === "1927-04-01"
    && years.yy["00年1月1日"] === "2000-01-01" && years.yy["99年1月1日"] === "1999-01-01" && years.yy["5年4月1日"] === null && years.yy_compact["990101"] === "1999-01-01")

// ------------------------------------------------------------------ 5 Era names
const era = {
    full: await read("ggge年M月d日", ["令和5年4月1日", "令和元年5月1日", "令和元年4月30日", "平成31年4月30日", "平成31年5月1日", "平成32年3月31日",
        "昭和64年1月7日", "昭和64年1月8日", "明治45年7月29日", "明治45年7月30日", "大正元年7月30日", "令和0年1月1日", "令和 5年 4月 1日", "慶応4年1月1日"], "date"),
    abbr: await read("ge.M.d", ["R5.4.1", "r5.4.1", "Ｒ５．４．１", "H31.4.30", "h31.5.1", "S64.1.7", "R 5.4.1", "5.4.1"], "date"),
    one: await read("gge/M/d", ["令5/4/1", "平31/4/30"], "date"),
    year_only: await read("ggge年", ["平成31年", "平成32年", "令和元年", "昭和64年", "昭和65年"], "date"),
    year_month: await read("ggge年M月", ["平成31年4月", "平成31年5月", "令和元年4月", "令和元年5月"], "date"),
}
result["5 era names"] = era
check("5 era names and the first year", era.full["令和5年4月1日"] === "2023-04-01" && era.full["令和元年5月1日"] === "2019-05-01" && era.full["令和 5年 4月 1日"] === "2023-04-01"
    && era.abbr["R5.4.1"] === "2023-04-01" && era.abbr["r5.4.1"] === "2023-04-01" && era.abbr["Ｒ５．４．１"] === "2023-04-01" && era.abbr["R 5.4.1"] === "2023-04-01" && era.one["令5/4/1"] === "2023-04-01")
check("5 validation at era changes (per day)", era.full["令和元年4月30日"] === null && era.full["平成31年4月30日"] === "2019-04-30" && era.full["平成31年5月1日"] === null
    && era.full["平成32年3月31日"] === null && era.full["昭和64年1月7日"] === "1989-01-07" && era.full["昭和64年1月8日"] === null
    && era.full["明治45年7月29日"] === "1912-07-29" && era.full["明治45年7月30日"] === null && era.full["大正元年7月30日"] === "1912-07-30" && era.full["令和0年1月1日"] === null)
check("5 an era not in the table, or a value without an era, does not match", era.full["慶応4年1月1日"] === null && era.abbr["5.4.1"] === null)
check("5 a format without month and day is per year, and per month if it has the month", era.year_only["平成31年"] === "2019-01-01" && era.year_only["平成32年"] === null && era.year_only["令和元年"] === "2019-01-01"
    && era.year_only["昭和64年"] === "1989-01-01" && era.year_only["昭和65年"] === null
    && era.year_month["平成31年4月"] === "2019-04-01" && era.year_month["平成31年5月"] === "2019-05-01" && era.year_month["令和元年4月"] === null && era.year_month["令和元年5月"] === "2019-05-01")

// ------------------------------------------------------------------ 6 Time, AM/PM, fractional seconds, time zone
const times = {
    hms: await read("yyyy/M/d H:mm:ss", ["2023/4/1 9:05:07", "2023/4/1 23:59:59", "2023/4/1 24:00:00", "2023/4/1 9:60:00", "2023/4/1 9:05", "2023/4/1  9:05:07"]),
    iso: await read("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", ["2023-04-01T09:05:07.123+09:00", "2023-04-01T09:05:07.1Z", "2023-04-01T09:05:07.123+0900"], "timestamptz"),
    tz_x: await read("yyyy-MM-dd HH:mmX", ["2023-04-01 09:05+09", "2023-04-01 09:05+0930", "2023-04-01 09:05Z", "2023-04-01 09:05 +09"], "timestamptz"),
    compact: await read("yyyyMMddHHmmss", ["20230401090507", "2023040190507"]),
    ampm: await read("yyyy/M/d ah:mm", ["2023/4/1 午前9:05", "2023/4/1 午後9:05", "2023/4/1 午前12:00", "2023/4/1 午後12:00", "2023/4/1 午前0:30", "2023/4/1 午後0:30",
        "2023/4/1 午後13:00", "2023/4/1 pm 1:00", "2023/4/1 AM 11:59", "2023/4/1 午後 1:00"]),
    ampm_after: await read("h:mm a", ["9:05 PM", "9:05pm", "12:00 AM"], "time"),
    kanji_time: await read("yyyy年M月d日 H時m分", ["2023年4月1日 13時30分", "2023年4月1日13時30分", "2023年4月1日 13時30分頃"]),
    weekday_time: await read("yyyy年M月d日", ["2024年11月27日(水) 08:22:12"]),
}
result["6 time"] = times
check("6 time ranges", times.hms["2023/4/1 9:05:07"] === "2023-04-01 09:05:07" && times.hms["2023/4/1 24:00:00"] === null && times.hms["2023/4/1 9:60:00"] === null
    && times.hms["2023/4/1 9:05"] === null && times.hms["2023/4/1  9:05:07"] === "2023-04-01 09:05:07")
check("6 fractional seconds and time zones", times.iso["2023-04-01T09:05:07.123+09:00"] === "2023-04-01 09:05:07.123+09:00" && times.iso["2023-04-01T09:05:07.1Z"] === "2023-04-01 09:05:07.1+00:00"
    && times.iso["2023-04-01T09:05:07.123+0900"] === null
    && times.tz_x["2023-04-01 09:05+09"] === "2023-04-01 09:05:00+09:00" && times.tz_x["2023-04-01 09:05+0930"] === "2023-04-01 09:05:00+09:30" && times.tz_x["2023-04-01 09:05 +09"] === "2023-04-01 09:05:00+09:00")
check("6 time without separators", times.compact["20230401090507"] === "2023-04-01 09:05:07" && times.compact["2023040190507"] === null)
check("6 AM/PM (12 o'clock and 0 o'clock)", times.ampm["2023/4/1 午前9:05"] === "2023-04-01 09:05:00" && times.ampm["2023/4/1 午後9:05"] === "2023-04-01 21:05:00"
    && times.ampm["2023/4/1 午前12:00"] === "2023-04-01 00:00:00" && times.ampm["2023/4/1 午後12:00"] === "2023-04-01 12:00:00"
    && times.ampm["2023/4/1 午前0:30"] === "2023-04-01 00:30:00" && times.ampm["2023/4/1 午後0:30"] === "2023-04-01 12:30:00"
    && times.ampm["2023/4/1 午後13:00"] === null && times.ampm["2023/4/1 pm 1:00"] === "2023-04-01 13:00:00" && times.ampm["2023/4/1 午後 1:00"] === "2023-04-01 13:00:00"
    && times.ampm_after["9:05 PM"] === "21:05:00" && times.ampm_after["9:05pm"] === "21:05:00" && times.ampm_after["12:00 AM"] === "00:00:00")
// A space in the format matches one or more only when both neighbors are digits, and zero or more otherwise
check("6 trailing Japanese time and weekday text is ignored", times.kanji_time["2023年4月1日13時30分"] === "2023-04-01 13:30:00" && times.kanji_time["2023年4月1日 13時30分頃"] === "2023-04-01 13:30:00"
    && times.weekday_time["2024年11月27日(水) 08:22:12"] === "2024-11-27")

// ------------------------------------------------------------------ 7 Shape per column type
const shapes: Record<string, unknown> = {}
for (const type of ["date", "timestamp", "timestamptz", "time", "text"] as const) {
    shapes[type] = {
        date_time: (await run({ patterns: ["yyyy/M/d H:mm"] }, ["2023/4/1 9:05"], type))[0][1],
        date_only: (await run({ patterns: ["yyyy/M/d"] }, ["2023/4/1"], type))[0][1],
        time_only: (await run({ patterns: ["H:mm"] }, ["9:05"], type))[0][1],
    }
}
result["7 column types"] = shapes
check("7 date is date only; time is time only", same(shapes.date, { date_time: "2023-04-01", date_only: "2023-04-01", time_only: "09:05:00" })
    && same(shapes.time, { date_time: "09:05:00", date_only: "00:00:00", time_only: "09:05:00" })
    && same(shapes.timestamp, { date_time: "2023-04-01 09:05:00", date_only: "2023-04-01", time_only: "09:05:00" }))
// The parsed value can be read by a DuckDB type cast
const casts: Record<string, unknown> = {}
for (const [type, duck, v, p] of [["date", "DATE", "2023/4/1 9:05", "yyyy/M/d H:mm"], ["timestamp", "TIMESTAMP", "2023/4/1 9:05:07.5", "yyyy/M/d H:mm:ss.S"],
    ["timestamptz", "TIMESTAMPTZ", "2023-04-01 09:05+09:00", "yyyy-MM-dd HH:mmXXX"], ["time", "TIME", "午後1:05", "ah:mm"]] as const) {
    const c = CompileDateFormat({ patterns: [p] }, type, CTX)
    casts[type] = String((await conn.runAndReadAll(`SELECT CAST(CAST(${c.sql(lit(v))} AS ${duck})${duck === "TIMESTAMPTZ" ? " AT TIME ZONE 'UTC'" : ""} AS VARCHAR) AS v`)).getRowObjectsJS()[0].v)
}
result["7 type casts"] = casts
check("7 readable through type casts", same(casts, { date: "2023-04-01", timestamp: "2023-04-01 09:05:07.5", timestamptz: "2023-04-01 00:05:00", time: "13:05:00" }))

// ------------------------------------------------------------------ 8 Multiple formats
const multi = {
    longest: await run({ patterns: ["yyyy/M/d", "yyyy/M/d H:mm"] }, ["2023/4/1", "2023/4/1 10:30", "2023/4/1 25:30", "2023/4/1(土) 10:30"]),
    reversed: await run({ patterns: ["yyyy/M/d H:mm", "yyyy/M/d"] }, ["2023/4/1", "2023/4/1 10:30"]),
    same_length: await run({ patterns: ["yyyy/M/d", "yyyy/d/M"] }, ["2023/4/1", "2023/4/13", "2023/13/4"], "date"),
    mixed: await run({ patterns: ["yyyy年M月d日", "ggge年M月d日", "ge.M.d", "M月d日"], year: 2025 }, ["2023年4月1日", "令和5年4月1日", "R5.4.1", "4月1日", "平成32年1月1日", "x"], "date"),
}
result["8 multiple formats"] = multi
check("8 the longest match wins (regardless of the written order)", same(multi.longest.map(r => [r[1], r[2]]), [["2023-04-01", 0], ["2023-04-01 10:30:00", 1], ["2023-04-01", 0], ["2023-04-01", 0]])
    && same(multi.reversed.map(r => [r[1], r[2]]), [["2023-04-01", 1], ["2023-04-01 10:30:00", 0]]))
check("8 the written order for the same length; a failed one moves to the next", same(multi.same_length.map(r => [r[1], r[2]]), [["2023-04-01", 0], ["2023-04-13", 0], ["2023-04-13", 1]]))
check("8 Japanese era, Gregorian and year-less formats side by side", same(multi.mixed.map(r => [r[1], r[2]]),
    [["2023-04-01", 0], ["2023-04-01", 1], ["2023-04-01", 2], ["2025-04-01", 3], ["平成32年1月1日", null], ["x", null]]))

// ------------------------------------------------------------------ 9 Handling values that do not match
const unmatchedValues = ["x", "", "  ", null, "２０２３年"]
const unmatched: Record<string, unknown> = {}
for (const [name, u, type] of [["error", "error", "date"], ["null", "null", "date"], ["today_date", "today", "date"], ["today_ts", "today", "timestamptz"],
    ["now_date", "now", "date"], ["now_ts", "now", "timestamp"], ["now_time", "now", "time"], ["fixed", { value: "1900-01-01" }, "date"]] as const) {
    unmatched[name] = (await run({ patterns: ["yyyy/M/d"], unmatched: u }, unmatchedValues, type)).map(r => r[1])
}
result["9 unmatched values"] = unmatched
check("9 empty is null; unmatched values follow each setting", same(unmatched, {
    error: ["x", null, null, null, "2023年"], null: [null, null, null, null, null],
    today_date: ["2026-10-27", null, null, null, "2026-10-27"], today_ts: ["2026-10-27 00:00:00", null, null, null, "2026-10-27 00:00:00"],
    now_date: ["2026-10-27", null, null, null, "2026-10-27"], now_ts: ["2026-10-27 13:45:06", null, null, null, "2026-10-27 13:45:06"],
    now_time: ["13:45:06", null, null, null, "13:45:06"], fixed: ["1900-01-01", null, null, null, "1900-01-01"],
}))

// ------------------------------------------------------------------ 10 Era table, no AM/PM words, reference day
const bare: DateFormatContext = { base: CTX.base }
let erasRequired = ""
try { CompileDateFormat({ patterns: ["ge.M.d"] }, "date", bare) } catch (e) { erasRequired = (e as Error).message }
const noWords = await run({ patterns: ["a h:mm"], unmatched: "null" }, ["午後1:00", "PM 1:00"], "time", bare)
const base = {
    tokyo: DateFormatBaseOf("Asia/Tokyo", new Date("2026-12-31T15:30:00Z")),
    utc: DateFormatBaseOf("UTC", new Date("2026-12-31T15:30:00Z")),
    la: DateFormatBaseOf("America/Los_Angeles", new Date("2026-12-31T15:30:00Z")),
    midnight: DateFormatBaseOf("Asia/Tokyo", new Date("2026-12-31T15:00:00Z")),
}
result["10 without a pack, and the base date"] = { eras_required: erasRequired, no_words: noWords, base }
check("10 g cannot be used without an era table", erasRequired.includes("eras_required"))
check("10 without words, only AM and PM", same(noWords.map(r => r[1]), [null, "13:00:00"]))
check("10 the base date is the date in that time zone (0 o'clock is 00)", same(base, {
    tokyo: { today: "2027-01-01", now: "2027-01-01 00:30:00" }, utc: { today: "2026-12-31", now: "2026-12-31 15:30:00" },
    la: { today: "2026-12-31", now: "2026-12-31 07:30:00" }, midnight: { today: "2027-01-01", now: "2027-01-01 00:00:00" },
}))
// When the reference day crosses a year, formats without a year and yy change
const newYear: DateFormatContext = { ...CTX, base: base.tokyo }
result["10 across new year"] = {
    md: (await run({ patterns: ["M月d日"], year: "import" }, ["12月31日"], "date", newYear))[0][1],
    yy: (await run({ patterns: ["yy/M/d"] }, ["27/1/1", "28/1/1"], "date", newYear)).map(r => r[1]),
}
check("10 across new year", same(result["10 across new year"], { md: "2027-12-31", yy: ["2027-01-01", "1928-01-01"] }))

// ------------------------------------------------------------------ 11 Regex shape (never create repeated adjacent whitespace)
const reOf = (p: string) => (CompileDateFormat({ patterns: [p], year: 2000 }, "timestamp", CTX).sql("x").match(/regexp_extract\(t, '((?:[^']|'')*)'/) ?? [])[1]
const shapesRe = ["yyyy/M/d", "yyyy年 M月 d日", "ge.M.d", "a h:mm", "yyyy M d", "M月d日", "yyyyMMdd"].map(p => [p, reOf(p)])
result["11 regular expressions"] = shapesRe
check("11 no adjacent repeated whitespace", shapesRe.every(([, re]) => !/\]\*\[\\t\\n\\v\\f\\r \]\*|\]\*\[\\t\\n\\v\\f\\r \]\+|\]\+\[\\t\\n\\v\\f\\r \]\*/.test(re ?? "")))
// A long run of whitespace does not take long
const slow = CompileDateFormat({ patterns: ["yyyy 年 M 月 d 日", "ggge 年 M 月 d 日"] }, "date", CTX)
const t0 = Date.now()
slow.apply(`2023${" ".repeat(50000)}年${" ".repeat(50000)}x`)
result["11 long whitespace"] = "ok"
check("11 fast even with long whitespace (JS)", Date.now() - t0 < 1000)

// ------------------------------------------------------------------ 12 * and E (day of week)
const skipParsed = {
    skip: parse("yyyy年M月d日(*) HH:mm:ss"),
    double: parse("yyyy/M/d ** H:mm"),
    quoted: parse("yyyy/M/d'*'"),
    full_width: parse("yyyy/M/d＊H:mm"),
    weekday: parse("yyyy/M/d (EEE)"),
    weekday_no_day: parse("yyyy年M月 E"),
    weekday_count: parse("yyyy/M/d EEEEE"),
}
result["12 parsing"] = skipParsed
check("12 ** is one; '*' is a literal; ＊ is *", same((skipParsed.double as { tokens: unknown[] }).tokens.filter(t => (t as { kind: string }).kind === "skip").length, 1)
    && same((skipParsed.quoted as { tokens: unknown[] }).tokens[5], { kind: "literal", text: "*" })
    && same((skipParsed.full_width as { tokens: unknown[] }).tokens[5], { kind: "skip" }))
check("12 error of E", (skipParsed.weekday_no_day as { issue?: { code: string } }).issue?.code === "weekday_needs_day"
    && (skipParsed.weekday_count as { issue?: { code: string } }).issue?.code === "bad_count" && "tokens" in skipParsed.weekday)
const skips = {
    weekday_skip: await read("yyyy年M月d日(*) HH:mm:ss", ["2024年11月27日(水) 08:22:12", "2024年11月27日(水・祝) 08:22:12", "2024年11月27日() 08:22:12",
        "2024年11月27日(水)  08:22:12", "2024年11月27日(Wed) 08:22:12", "2024年11月27日(3) 08:22:12", "2024年11月27日 08:22:12"]),
    skip_between: await read("yyyy/M/d*H:mm", ["2024/11/27 8:22", "2024/11/27(水)8:22", "2024/11/27T8:22", "2024/11/278:22", "2024/11/27 08:22"]),
    skip_head: await read("*yyyy年M月d日", ["西暦2024年11月27日", "2024年11月27日", "第3回2024年11月27日"], "date"),
    weekday: await read("yyyy年M月d日(E) H:mm:ss", ["2024年11月27日(水) 08:22:12", "2024年11月27日(水曜日) 08:22:12", "2024年11月27日(木) 08:22:12",
        "2024年11月27日(Wed) 08:22:12", "2024年11月27日(wednesday) 08:22:12", "2024年11月27日(Thu) 08:22:12", "2024年11月27日(祝) 08:22:12"]),
    weekday_en: await read("EEE, d/M/yyyy", ["Wed, 27/11/2024", "Tue, 27/11/2024", "Sun, 1/1/2023", "Sat, 29/2/2020", "Sat, 1/1/1"], "date"),
    weekday_era: await read("ggge年M月d日(E)", ["令和6年11月27日(水)", "令和6年11月27日(火)"], "date"),
}
result["12 * and E"] = skips
check("12 * skips non-digits (even empty, and whitespace)", ["2024年11月27日(水) 08:22:12", "2024年11月27日(水・祝) 08:22:12", "2024年11月27日() 08:22:12",
    "2024年11月27日(水)  08:22:12", "2024年11月27日(Wed) 08:22:12"].every(v => skips.weekday_skip[v] === "2024-11-27 08:22:12")
    && skips.weekday_skip["2024年11月27日(3) 08:22:12"] === null && skips.weekday_skip["2024年11月27日 08:22:12"] === null)
check("12 * does not swallow digits; * between digit symbols is one or more", skips.skip_between["2024/11/27 08:22"] === "2024-11-27 08:22:00" && skips.skip_between["2024/11/27 8:22"] === "2024-11-27 08:22:00" && skips.skip_between["2024/11/27(水)8:22"] === "2024-11-27 08:22:00"
    && skips.skip_between["2024/11/27T8:22"] === "2024-11-27 08:22:00" && skips.skip_between["2024/11/278:22"] === null
    && skips.skip_head["西暦2024年11月27日"] === "2024-11-27" && skips.skip_head["2024年11月27日"] === "2024-11-27" && skips.skip_head["第3回2024年11月27日"] === null)
check("12 E checks the weekday", skips.weekday["2024年11月27日(水) 08:22:12"] === "2024-11-27 08:22:12" && skips.weekday["2024年11月27日(水曜日) 08:22:12"] === "2024-11-27 08:22:12"
    && skips.weekday["2024年11月27日(Wed) 08:22:12"] === "2024-11-27 08:22:12" && skips.weekday["2024年11月27日(wednesday) 08:22:12"] === "2024-11-27 08:22:12"
    && skips.weekday["2024年11月27日(木) 08:22:12"] === null && skips.weekday["2024年11月27日(Thu) 08:22:12"] === null && skips.weekday["2024年11月27日(祝) 08:22:12"] === null)
check("12 English weekdays, leap days, year 1 January 1 (Monday), era names", skips.weekday_en["Wed, 27/11/2024"] === "2024-11-27" && skips.weekday_en["Tue, 27/11/2024"] === null
    && skips.weekday_en["Sun, 1/1/2023"] === "2023-01-01" && skips.weekday_en["Sat, 29/2/2020"] === "2020-02-29" && skips.weekday_en["Sat, 1/1/1"] === null
    && skips.weekday_era["令和6年11月27日(水)"] === "2024-11-27" && skips.weekday_era["令和6年11月27日(火)"] === null)
// 1/1/1 is a Monday and 9999-12-31 is a Friday (proleptic Gregorian). yyyy is 4 digits, so write it as 0001
const year1 = await read("EEE yyyy/M/d", ["Mon 0001/1/1", "Sun 0001/1/1", "Fri 9999/12/31"], "date")
result["12 edge years"] = year1
check("12 weekdays of edge years", year1["Mon 0001/1/1"] === "0001-01-01" && year1["Sun 0001/1/1"] === null && year1["Fri 9999/12/31"] === "9999-12-31")
const skipRe = ["yyyy年M月d日 (*) H:mm", "yyyy/M/d * H:mm", "* yyyy/M/d", "yyyy/M/d (E) H:mm"].map(p => [p, reOf(p)])
result["12 regular expressions"] = skipRe
check("12 no repeated whitespace next to *", skipRe.every(([, re]) => !/\[\^0-9\]\*\[\t|\]\*\[\^0-9\]\*|\]\+\[\^0-9\]\*/.test(re ?? "")))
const t1 = Date.now()
CompileDateFormat({ patterns: ["yyyy/M/d(*) H:mm", "yyyy/M/d*(*)*H:mm"] }, "timestamp", CTX).apply(`2023/4/1${"(".repeat(3000)}x`)
check("12 fast even with long character runs (JS)", Date.now() - t1 < 1000)

// ------------------------------------------------------------------ 13 MMM and MMMM (month names)
const monthParsed = { short: parse("d-MMM-yyyy"), full: parse("MMMM d, yyyy"), packed: parse("yyyyMMMdd") }
result["13 parsing"] = monthParsed
check("13 MMM and MMMM can be parsed", Object.values(monthParsed).every(r => "tokens" in r))
const months = {
    dmy: await read("d-MMM-yyyy", ["27-Nov-2024", "27-nov-2024", "27-NOVEMBER-2024", "1-Sept-2024", "1-Sep-2024", "29-Feb-2023", "27-Nob-2024", "27-11-2024"], "date"),
    mdy: await read("MMM d, yyyy", ["Nov 27, 2024", "November 27, 2024", "May 1, 2024", "Nov 27 , 2024", "Nov27, 2024"], "date"),
    full: await read("MMMM d, yyyy h:mm a", ["November 27, 2024 8:22 PM", "Nov 27, 2024 8:22 am"]),
    packed: await read("yyyyMMMdd", ["2024Nov27", "2024nov7"], "date"),
    yy: await read("d-MMM-yy", ["27-NOV-24", "1-Jan-99"], "date"),
    weekday: await read("EEE MMM d HH:mm:ss * yyyy", ["Wed Nov 27 08:22:12 JST 2024", "Thu Nov 27 08:22:12 JST 2024"]),
}
result["13 MMM"] = months
check("13 abbreviated names, full names, letter case, Sept", months.dmy["27-Nov-2024"] === "2024-11-27" && months.dmy["27-nov-2024"] === "2024-11-27"
    && months.dmy["27-NOVEMBER-2024"] === "2024-11-27" && months.dmy["1-Sept-2024"] === "2024-09-01" && months.dmy["1-Sep-2024"] === "2024-09-01")
check("13 a non-calendar day, an unknown word, or a numeric month does not match", months.dmy["29-Feb-2023"] === null && months.dmy["27-Nob-2024"] === null && months.dmy["27-11-2024"] === null)
check("13 MMM d, yyyy", months.mdy["Nov 27, 2024"] === "2024-11-27" && months.mdy["November 27, 2024"] === "2024-11-27" && months.mdy["May 1, 2024"] === "2024-05-01"
    && months.mdy["Nov 27 , 2024"] === "2024-11-27" && months.mdy["Nov27, 2024"] === "2024-11-27")
check("13 time, no separators, yy, weekday", months.full["November 27, 2024 8:22 PM"] === "2024-11-27 20:22:00" && months.full["Nov 27, 2024 8:22 am"] === "2024-11-27 08:22:00"
    && months.packed["2024Nov27"] === "2024-11-27" && months.packed["2024nov7"] === "2024-11-07"
    && months.yy["27-NOV-24"] === "2024-11-27" && months.yy["1-Jan-99"] === "1999-01-01"
    && months.weekday["Wed Nov 27 08:22:12 JST 2024"] === "2024-11-27 08:22:12" && months.weekday["Thu Nov 27 08:22:12 JST 2024"] === null)
// The pack's month words (English words are not removed)
const packMonths = Object.fromEntries((await run({ patterns: ["d MMMM yyyy"], unmatched: "null" }, ["27 noviembre 2024", "27 Nov 2024", "27 enero 2024"], "date",
    { ...CTX, months: [["ene", "enero"], ["feb"], ["mar"], ["abr"], ["may", "mayo"], ["jun"], ["jul"], ["ago"], ["sept"], ["oct"], ["nov", "noviembre"], ["dic"]] }))
    .map(([v, r]) => [v, r]))
result["13 pack words"] = packMonths
check("13 month words of the pack", packMonths["27 noviembre 2024"] === "2024-11-27" && packMonths["27 Nov 2024"] === "2024-11-27" && packMonths["27 enero 2024"] === "2024-01-27")

result["js_sql_mismatches"] = jsSqlMismatches
check("JS and SQL agree", jsSqlMismatches.length === 0)

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    console.error(JSON.stringify(result, null, 1).slice(0, 20000))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
