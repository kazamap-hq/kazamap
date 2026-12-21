# Date and time formats in imports

> For: anyone importing a file whose dates or times are written in a way kazamap does not read by itself — `4/1` without a year, `23/4/1`, `20230401`, `Wed, 27 Nov 2024 8:22 PM`, `27.11.2024`.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/date-formats.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. Where to set it

- On the import screen, open a column's normalize menu and choose **Date format…**. The dialog tries common formats on the column's sample values and lists the ones that match, with the number of matches. Click one to add it, or write your own
- The dialog shows how many sample values match and examples of the ones that do not. The table grid shows the value read from each cell
- In an ImportPlan it is the column's `date_format`: `{ "patterns": ["d.M"], "year": 2026, "unmatched": "null" }`
- The AI assist on the import screen can suggest formats, and AI clients (MCP) can try formats with the `try_date_format` tool before drafting an import

A date format works on columns of type `date`, `timestamp`, `timestamptz` or `time`. Values that are already dates or times in the file (date cells in xlsx, DATE in Parquet) are imported as they are, without the format. When some sample values do not match and unmatched values fail the import, the column's normalize button turns yellow. It cannot be combined with a value reading in the same column (`number`, a language pack's reading such as `en_us.date_mdy`, …); choosing one removes the other.

## 2. Symbols

The letters follow Unicode LDML (the same as Java, .NET, ICU and date-fns), with a few additions (`*`, and era names from a language pack).

| Symbol | Meaning | Example value |
|---|---|---|
| `yyyy` | year, 4 digits | `2023` |
| `yy` | year, 2 digits (§4) | `23` |
| `M` / `MM` | month (**uppercase**) | `4`, `04` |
| `MMM` / `MMMM` | month name, short or long (either reads both). English always, plus the language pack's words | `Nov`, `November`, `Sept` |
| `d` / `dd` | day | `1`, `01` |
| `H` / `HH` | hour, 0–23 | `13` |
| `h` / `hh` | hour, 1–12 (with `a`) | `1` |
| `a` | AM / PM (any case), and the language pack's words | `PM`, `pm` |
| `m` / `mm` | minute (**lowercase**) | `30` |
| `s` / `ss` | second | `05` |
| `S` … `SSSSSSSSS` | fraction of a second | `123` |
| `X` / `XX` / `XXX` | time zone | `Z`, `+09`, `+0900`, `+09:00` |
| `g` / `gg` / `ggg` | era name, short to long (only with a language pack that has eras) | the pack's era names |
| `e` | year of the era (with `g`) | `5` |
| `E` … `EEEE` | weekday, short or long (any number of letters reads both), checked against the date. English always, plus the language pack's words | `Wed`, `Wednesday` |
| `*` | any non-digit text, possibly none (kazamap's own; not in LDML) | `(Wed)`, `(holiday)`, `Wed` |

- `M` is the month and `m` is the minute. `yyyy-mm-dd` is a common mistake; the dialog warns about it
- Every other character must appear as written. Put letters in single quotes to match them literally (`yyyy-MM-dd'T'HH:mm`; `''` is a quote)
- `g` and `e` go together, and not with `y`. `a` needs `h` or `H`. `E` needs `M` and `d`. LDML's `G` (BC/AD) is not supported
- **Text in the middle**: `2024/11/27 (Wed) 08:22:12` reads with `yyyy/M/d (E) HH:mm:ss` (the weekday must be right for the date, so a typo in the date is caught) or `yyyy/M/d (*) HH:mm:ss` (anything without digits between the brackets is skipped). `*` never skips digits, takes the spaces around it, and needs at least one character when it sits right between two numbers (`d*H`). Write `'*'` to match `*` itself
- **Month names**: `27-Nov-2024` reads with `d-MMM-yyyy`, `November 27, 2024` with `MMM d, yyyy`, and the output of the Unix `date` command (`Wed Nov 27 08:22:12 JST 2024`) with `EEE MMM d HH:mm:ss * yyyy` (the time zone name is skipped; the column's time zone is used)
- Numbers must be written in digits. Numbers written as words (`first of April`) are not read (a language pack with eras may add a word for the first year of an era)
- A language pack explains its words, eras and format candidates in its own guide. The ones of the packs in this kazamap are listed here (nothing is listed when the build has none):

<!-- kazamap:pack-guides date-formats -->

## 3. How values are matched

- **Width and dashes.** Full-width characters become half-width and dash-like characters become `-`, both in the values and in the patterns. `２０２３−４−１` matches `yyyy-M-d`
- **Digits.** `M`, `d`, `H`, `h`, `m`, `s` read 1 or 2 digits. Two letters (`MM`, `dd`, …) read exactly 2 digits only where digit fields follow each other without a separator (`yyyyMMdd`)
- **Spaces.** Spaces are optional between a number and a separator (`2023 / 4 / 1`). A space written in the pattern is optional too (`h:mm a` also reads `1:30PM`), except between two numbers (`yyyy/M/d H:mm`), where the value needs at least one space
- **Text after the match is ignored.** `2023-04-01 (Sat)` matches `yyyy-MM-dd`. Text before it is not (`(Sat) 2023-04-01` does not match). A number is never cut in the middle: `yyyy/M/d` does not read `2023/4/123`
- **Several patterns.** Each value is read with the pattern that matches the longest part of it, so the order does not matter: with `yyyy/M/d` and `yyyy/M/d H:mm`, `2023/4/1 10:30` uses the second. On a tie, the first one written wins
- **Impossible dates do not match**: month 13, February 30, February 29 of a common year, a weekday (`E`) that is not the weekday of the date, and era dates outside the era (with a language pack that has eras). A pattern with only an era year is checked by year

## 4. Missing years, two-digit years and "today"

- A pattern without a year (`d.M`) needs **the year**: a number, or "the year of the import day"
- A two-digit year is read as the year within the 100 years up to the import day (in 2026, `26` is 2026 and `27` is 1927)
- "The import day" is the day the import runs, in the column's time zone (or the server's). A scheduled import uses each run's day. The preview uses your browser's today
- Importing December's table in January with "the year of the import day" puts December in the new year. Give the year as a number when you know it

## 5. Values that match no pattern

Choose what happens to them:

| Choice | Result |
|---|---|
| Fail the import (default) | The import stops with the column name and the value |
| NULL | The cell is empty |
| Today | 00:00 of the import day (not for `time` columns) |
| Now | The time the import runs |
| A fixed value | Written in ISO form: `2026-04-01`, `2026-04-01 00:00:00`, `09:00:00` (`timestamptz` may add `+09:00`) |

Empty cells stay empty (NULL) whatever you choose.

## 6. Column types

- A `date` column keeps only the date, even if the pattern has a time
- A `time` column needs an hour (`H` or `h`) in every pattern
- A `timestamptz` column uses the time zone in the value (`X`) when the pattern has one, otherwise the column's time zone
- When you apply a format to a column whose type is not a date or time, the type is chosen from the patterns: date only → `date`, date and time → `timestamp`, with a time zone → `timestamptz`, time only → `time`

## 7. Limits

kazamap reads a value exactly as the pattern says; it does not guess what the value means.

- **A pattern without a year uses the year you set, or the year of the import day** (§4). A table that runs from December into January needs a year column, or a fix with SQL after the import. A scheduled import uses the year of each run
- **Era dates outside the era do not match** (with a language pack that has eras): a date written before an era changed, for a day after the change, is handled as a value that matches no pattern (§5)
- **Text after the match is ignored** (§3), so a pattern that is too short reads only the start of a value. Check the preview, and write a longer pattern
- **Numbers written as words are not read** (§2)

A language pack's guide (§2) covers its own eras and numerals.
