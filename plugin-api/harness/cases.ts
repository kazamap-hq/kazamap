// Shape of the contract test cases (plugins/<id>/test/contract.json).
// Pack authors write small cases per definition. The harness (run.ts) runs them through the pack's definitions, compares the result with
// test/contract.golden.json, and checks that the JS and SQL versions (DuckDB macros, PG expressions) agree. Case files are relative to test/.
// It is data only (JSON) so that both AIs and people can write it easily and reviewers can read the contents

/** Sample column names and values (passed to the looksLike guess) */
export interface ColumnSample {
    name: string
    values: (string | null)[]
}

/** Sample of a given file (checked with a scenario's detect) */
export interface FileSample {
    format: string
    /** Column names (geometry: true is the geometry column) */
    columns: (string | { name: string, geometry: true })[]
    /** Column name -> sample values */
    values?: Record<string, string>
}

export interface ContractCases {
    /** Normalizer id -> sample values (JS apply and the DuckDB macro must give the same result) */
    normalizers?: Record<string, { values: string[], columns?: ColumnSample[] }>
    /** Code key id -> sample values (JS normalize and PG keySql must give the same key) and sample columns (looksLike) */
    codeKeys?: Record<string, { values: (string | null)[], columns?: ColumnSample[] }>
    /** Grid id -> sample values (JS bounds and the DuckDB macro's polygon must cover the same extent) and sample columns */
    grids?: Record<string, { values: string[], columns?: ColumnSample[] }>
    /**
     * SRID: text hints (file names, .prj contents etc.) and transform samples (source coordinates -> 4326, inside the manifest's bbox?).
     * x is east and y is north (even for SRIDs whose EPSG axis order is north, east). With lon and lat, also checks that the transformed
     * point lands there (within about 0.001 degrees): in a small country or region, swapped x and y can still fall inside the bbox.
     * Every SRID listed in srids is checked to be found in PROJ, even without samples
     */
    srid?: { hints?: string[], points?: { srid: number, x: number, y: number, lon?: number, lat?: number }[] }
    /** Reader id -> sample files (name is the file name passed to the check; defaults to the name of file) */
    readers?: Record<string, { file: string, name?: string }[]>
    /**
     * Scenario id -> samples. scopes: fetch ranges (the range check and the expanded URLs); files: files checked with detect;
     * columns: column name lists checked against the column presets
     */
    scenarios?: Record<string, { scopes?: Record<string, string[]>[], files?: FileSample[], columns?: string[][] }>
    /**
     * Geocoder id -> dictionary (the first rows of reference data, as CSV with columns in the roles of dictionary.columns; omitted for
     * geocoders without a dictionary, such as the US one), sample addresses (parsed results) and sample columns (looksLike)
     */
    geocoders?: Record<string, { dictionary?: string, addresses: string[], columns?: ColumnSample[] }>
    /** Word dictionary: sample table rows (detecting total rows and note rows) */
    words?: { rows: (string | null)[][] }
}
