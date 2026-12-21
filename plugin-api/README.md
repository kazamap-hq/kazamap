# kazamap-plugin-api

> The Japanese translation is in the ja_jp pack (`plugins/all_jp/ja_jp/plugin-api/README.md`).

The contract between kazamap and its language and region packs (`plugins/<id>/`, or `plugins/<bundle>/<id>/` inside a bundle), and the tools that check packs.

| File | What it is |
|---|---|
| `index.ts` | The contract: the types and constants a pack uses (`RegionPack` and its parts, `PLUGIN_API_VERSION`, …). No dependencies |
| `gen.mjs` | Reads `plugins/*/kazamap-plugin.json` and writes `shared/plugins.gen.ts`, which imports the packs statically (runs before the build). Each pack's `shared/` goes through `check_code.ts`; a pack that fails is left out with the reason as an error (exceptions only by name in `KAZAMAP_PLUGINS_CHECK_EXEMPT`; results are cached by content hash). `--list0` prints the packs that will be loaded (used by CI and the font build). Before the code check it verifies the official signature; an unsigned pack goes in only when named in `KAZAMAP_PLUGINS_UNSIGNED` (the result is `review` in plugins.gen.ts). `KAZAMAP_PLUGINS=none` (or `--none`) builds without packs |
| `signature.mjs` | The official review signature: contentHash, the shape of the signature file (`kazamap-plugin.sig`), verification (id and folder match, expiry, revocation, minimum version) and the decision to load. Used by `gen.mjs`. Samples: `harness/signature_cases.ts` (`npm run plugin:sig`) |
| `sign.mjs` | Makes and verifies signatures (`sign`, `verify`, `public-key`, `hash`; Ed25519 in KMS, or a PEM for trying it out). Used by the signing job of a pack's repository |
| `trust.json` | The trust table (public keys, revocations, minimum versions). While it has no key, unsigned packs are loaded with a warning |
| `ci/` | Tools for a pack repository's CI (the gate, the check before signing, the AI first-pass review) and how to set them up (`ci/README.md`). Samples: `harness/ci_cases.ts` (`npm run plugin:ci`) |
| `pack_list_check.mjs` | In the CI check, makes sure no pack in the folder was skipped by `gen.mjs --list0` (no manifest, unreadable, …) |
| `check.ts` | The check of a pull request to an official pack. Fails what a machine can decide, and lists what people must look at (SQL, hosts fetched from, fonts, boundary lines). `--base <git ref or folder>` switches to the diff mode (a level L0–L4 per changed item and for the whole pull request; the list for people shows only what changed. `--full` for everything, `--json` for the result as JSON) |
| `snapshot.ts` | The snapshot for the diff mode (the items of a loaded pack, a hash per function, the hosts per fetcher, the sha256 of each file), and the diff and level between two snapshots. The table of shared hosts (GitHub, S3, …) `SHARED_HOSTS` is here too. Samples: `harness/snapshot_cases.ts` (`npm run plugin:diff`) |
| `check_code.ts` | The code check of `check.ts` for `shared/`: an allow list of globals and syntax, using TypeScript's syntax tree and type checker. Samples: `harness/check_code_cases.ts` (`npm run plugin:check-code`) |
| `sql_allow.ts` | The SQL check of `check.ts`: an allow list over the syntax tree of keySql (PG) and of sql and macros (DuckDB) — functions, operators, types and kinds of clauses; no tables or table functions. SQL is a template with `{value}` written once, not a function. Samples: `harness/sql_allow_cases.ts` (`npm run plugin:sql`) |
| `guard_keys.mjs` | A guard at run time: rewrites a pack's `a[k]` so that keys like `constructor` and `__proto__` throw. `gen.mjs` writes the rewritten copy to `shared/plugins.guarded/`, and `plugins.gen.ts` imports the copy. `check.ts` and the harness copy through `guarded_import.ts` before loading. Samples: `harness/guard_keys_cases.ts` (`npm run plugin:guard`) |
| `ui_texts.ts`, `check_ui_texts.ts` | The type of the screen texts, `UiTexts` (made from the core's English), for a language pack's translation, and the check of a pack's `webui/locales/<locale>/` (objects of strings only; a list of missing and extra keys). Samples: `harness/check_ui_texts_cases.ts` (`npm run plugin:check-ui-texts`) |
| `harness/` | The contract test harness. Runs samples through a pack's definitions and compares with the golden file (do the JS and SQL versions give the same result, and so on) |
| `template/` | A template for a pack (`kazamap-plugin.json`, an empty `RegionPack`, the frame of the contract test, the CI of a pack repository). How to make one: [docs/plugins/README.md](../docs/plugins/README.md) |
| `template_import/` | A template for an import pack (`kind: "import"`; scenarios only), with one sample scenario and its samples. It may have only `scenarioGroups`, `scenarios`, `references` and `texts` (`KIND_FIELDS` in the core's `shared/plugin/registry.ts`; a pack that writes other fields is not loaded) |

The zod schema of the manifest lives on the checking side (the core's `shared/plugin/types.ts`), because putting zod in the contract would load two copies of zod. The core's type check makes sure the schema and the types in `index.ts` have the same shape.

## Using it from a pack

A pack may import only the **types** of this contract (`import type`) and files inside its own `shared/`. Names that start with `__kz_` are reserved (the guard functions and markers the build adds).

```ts
import type { RegionPack } from "kazamap-plugin-api"
```

`kazamap-plugin-api` resolves to `plugin-api/index.ts` through `paths` in tsconfig (written in the tsconfig of shared, api and webui). Being types only, it disappears at run time, and the bundler needs no setting.

## Checking a pack

Run from kazamap's `api` folder (it uses api's DuckDB and PG). The pack may be outside `plugins/`.

```bash
cd api && npm run plugin:check -- ../plugins/us_all/us --official
```

```bash
cd api && npm run plugin:test -- ../plugins/us_all/us
```

- `plugin:check`: the pull request check (`check.ts`). `--official` fails a pack without maintainers (`maintainers` in `kazamap-plugin.json`)
- `plugin:test`: the contract test. The samples are the pack's `test/contract.json` (shape: `harness/cases.ts`), the result is `test/contract.golden.json`. `--update` rewrites the golden file (always read the diff). The PG expressions of code keys are compared with the JS version only when PG is reachable (`KAZAMAP_CONTRACT_PG_URL` → `GOLDEN_SUPERUSER_URL` → the golden default). `--require-pg` fails when it is not
- `plugin:typecheck`: the type check of this plugin-api

The contract test fails when: the pack cannot be loaded on its own, a definition has no sample, the JS and SQL versions (DuckDB macros, PG expressions) differ, the SRID table has an SRID PROJ does not know, a transformed sample falls outside the manifest's bbox, a reader cannot read its sample, or the result differs from the golden file.

In GitHub Actions, `.github/workflows/plugins.yml` runs both for each pack in `plugins/` and for the template (`template/`).
