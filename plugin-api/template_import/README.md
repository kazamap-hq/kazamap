# kazamap-plugin-template-import

A template for an import pack (`kind: "import"`) for [kazamap](https://github.com/kazamap-hq/kazamap). It has no region and holds only import scenarios (declarations that import a known file in a known way). How to build one: "Import packs" in kazamap's docs/plugins/README.md.
After copying it, rewrite this README for your pack (the table of contents, how to use it, the license).

| What it has | File |
|---|---|
| (Example) A list of facilities (CSV with latitude and longitude) | `shared/index.ts` |

## Use

Clone it into kazamap's `plugins/<id>`. It is active when it is in the build (do not list it in `regions` in `app.yaml`). Its scenarios appear in the "Public data" list of the import screen, and as candidates for files they match.

```bash
git clone <this repository> kazamap/plugins/<id>
```

## Check

Run from kazamap's `api` (the checker and the contract test; see kazamap's plugin-api/README.md).

```bash
cd kazamap/api && npx tsx ../plugin-api/check.ts ../plugins/<id> --official
```

```bash
cd kazamap/api && npx tsx ../plugin-api/harness/run.ts ../plugins/<id>
```

## License

Apache-2.0 (the pack's definitions). The license and attribution of the data each scenario imports are in its `license` and `attribution`.
