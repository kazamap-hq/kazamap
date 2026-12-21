// SECURITY (SQL): at startup, checks the keySql of region pack code keys (SQL templates that run on the user's PG) against an allow list
// of syntax tree nodes. This applies the same check as check.ts (pack PRs, pack authors' machines) to unsigned community packs as well.
// Packs that fail are not loaded (registry). DuckDB sql and macros (run in the import child process and in the web UI's DuckDB-WASM)
// are checked only by check.ts.
import { loadModule, parseSync } from "libpg-query"
import { UseCodeKeySqlCheck } from "kazamap-shared/plugin/registry"
import { CheckPgTemplateAst, PgTemplateCheckSql, SqlCheckColumn } from "kazamap-shared/plugin/sql_allow"

/** keySql template -> list of problems (syntax errors count as problems) */
export const CodeKeySqlProblems = (template: string): string[] => {
    const column = SqlCheckColumn()
    try {
        return CheckPgTemplateAst(parseSync(PgTemplateCheckSql(template, column)), column)
    } catch (e) {
        return [`syntax: ${(e as Error).message.split("\n")[0]}`]
    }
}

/** Loads libpg-query and hands the keySql check to the registry. Call once before packs are used (before api starts accepting requests) */
export const UsePluginSqlCheck = async (): Promise<void> => {
    await loadModule()
    UseCodeKeySqlCheck(CodeKeySqlProblems)
}
