# kazamap-plugin-template

A template for a region pack for [kazamap](https://github.com/kazamap-hq/kazamap). How to build one: kazamap's docs/plugins/README.md.
After copying it, rewrite this README for your pack (the table of contents, how to use it, the license).

| What it has | File |
|---|---|
| (Example) Public data scenario: administrative boundaries (states, counties) from the ○○ agency | `shared/scenarios.ts` |
| (Example) SRID: UTM on the ○○ datum | `shared/srid.ts` |

## Use

Clone it into kazamap's `plugins/<id>` and add `<id>` to `regions` in `app.yaml` (it can also be chosen under "Countries and regions" in setup).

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

Apache-2.0 (the pack's code). The license and attribution of the data each scenario imports are in its `license` and `attribution`.
