# How pack pull requests are received and judged

This file is passed whole to the AI first-pass review (`ai_review.mjs --design`). It states the rules a pack pull request is judged by.

**Only pack repositories accept pull requests.** The core takes issues only. Packs need local knowledge (regulations, code systems, local languages) that the maintainers alone cannot write. What a pack can do is narrowed by machine (the allowlists below); the core's code (the SQL sandbox, authentication, migrate) cannot be narrowed that way.

The approach: **capability (what a change makes possible) is narrowed by machine allowlists; correctness is left to the contract tests and the local maintainers. Humans read only the diffs that increase capability.**

## 1. The machine check (`plugin-api/check.ts`)

- **Code in shared**: an allowlist over the TypeScript syntax tree and types (`plugin-api/check_code.ts`). Only allowed globals and syntax may be used (node APIs, `fetch`, `eval`, `Function`, dynamic `import()`, `constructor`, `__proto__` and the like fail). A pack that fails the check is not loaded, neither by `check.ts` nor by the build (`gen.mjs` reports the reason, leaves that pack out and builds with the others; if the check cannot run, the build stops). The only exception is a pack a human has reviewed and names in `KAZAMAP_PLUGINS_CHECK_EXEMPT`. `a[k]` with a `string` key, regular expressions built from expressions, and regular expressions that may backtrack badly do not fail; they are reported to humans as "possible escape routes".
- **Runtime guards**: the key type of `a[k]` can be faked with `any`, type assertions or array covariance (reaching `Function` through `constructor`). So at build time `gen.mjs` writes a copy (`shared/plugins.guarded/`) in which `a[k]` is rewritten to a guarding function, and the api and the web UI load the copy. The api also runs with `--disallow-code-generation-from-strings`, and the web UI stops eval with CSP (eval is always blocked, even in the simple mode).
- **SQL**: `keySql` and `sql` are not functions but template strings in which `{value}` is written once (`ApplySqlTemplate`). PG is parsed with libpg-query and DuckDB with `json_serialize_sql`, and the syntax trees are checked against an allowlist (`plugin-api/sql_allow.ts`). PG's `keySql` passes the same check again when the api starts; a pack that fails is not loaded.
  - The check replaces `{value}` (`SQL_VALUE`) with a column name carrying a random suffix per check, and counts that the column is referenced exactly once. With a fixed name, a pack could write that name directly and hide `SQL_VALUE` inside a string or a comment.
- **Fonts**: packs have no shell scripts. A pack declares the source URL, sha256 and license in `data/fonts.json`, and the core's `webui/fonts/build_all.sh` builds from it. At most 16 sources; source hosts are names only (no IPs, `localhost` or single-label names); fetching has a time limit. A fontstack name that collides with the core or another pack stops the build (the same url and sha256 declared twice is allowed).
- **One list of packs**: only `gen.mjs` decides which packs are loaded (`--list0`), and the CI check and the font build use the same list. Two packs with the same id stop the build. CI also checks that no pack left out of the list (no manifest, unreadable) is present (`plugin-api/pack_list_check.mjs`).
- Also: imports only from the contract types and inside the pack; no npm dependencies of its own; no functions or triggers created in PG; fetch hosts written statically in the manifest; sources and licenses of scenarios and basemaps; the shape of a basemap's `tone` and `colors`; LICENSE; maintainers; the golden files of the contract tests.

The rules for writing packs are in `docs/plugins/README.md`, section 0.

## 2. Diffs and risk levels (`check.ts --base`)

`--base <git ref or directory>` compares the previous version with the current one and reports only what changed, with a level. CI labels the pull request `risk/L0` to `risk/L4`.

| Level | Examples | Who reads it |
|---|---|---|
| L0 docs and tests | README, guides, samples and golden files | Pack maintainers |
| L1 data | Texts, display names, URLs on existing hosts, scenario columns, masters, rows of the SRID table | Pack maintainers |
| L2 new declarations | New hosts, license categories, boundary lines (disputed territories), changes to SQL within the allowlist | Maintainers plus a core reviewer (only the changed items) |
| L3 code | Changes to functions in shared (passing the check) | Maintainers plus a core reviewer (the possible escape routes and the list of changed functions); the full text by AI models of two different families |
| L4 privileged | Code outside shared and test, build and CI, tool settings, `apiVersion`/`kind`/`packs`, anything failing the check | **Not accepted from outside contributors.** A maintainer or an agent writes it from an issue |

- For shared hosts where anyone can put files (GitHub, S3 and the like), "existing" is judged by host plus path prefix. The table (`SHARED_HOSTS`) lives in the core.
- When the previous version cannot be read (for example right after the contract changes), or the code check fails, the whole pull request is L4 and its full text is shown.
- A level only protects if it is enforced: CI passes `--base origin/<target>` to every pack with the full history (a shallow checkout cannot read the base, so everything becomes L4). A pull request at L2 or above cannot merge without a core reviewer's approval, through a required status check and a ruleset. The base version is also loaded by this process, so the base must be a signed (or, before signing, merged) version.
- Authors can run the same check locally (`docs/plugins/README.md`, section 7).

## 3. The AI first-pass review

- It runs in the pack repository's CI. For pull requests from forks, `workflow_run` receives only the diff and the check's result; the pull request's code is not run. API keys are secrets of that job's environment only.
  - The only artifact it receives is the one written by the judging job (which runs neither the contract tests nor the samples). Nothing is taken from the contract test job: a job in which pull request code ran can rewrite its artifacts.
  - The pack's texts, guides, `ai` descriptions and hints are passed as data wrapped in delimiters, and the prompt says not to follow instructions inside them. The AI's findings are never the basis for the level or for merging (the level is decided by machine).
- Passed: the diff, the check's result and these rules. The pull request's description and comments are not passed. Anything in the code or data that claims to be "reviewed" or the like is reported as a finding.
- The AI's reply is posted to the pull request with mentions disabled, truncated, and inside a fenced code block longer than any backtick run inside it (no Markdown, HTML, links or images are rendered, and it cannot be closed from inside; `SanitizeReview`).
- The AI gives findings and the lines a human should read. **It does not approve.** The models are Claude and Gemini (Grok if needed). No Chinese providers. Models of the same family are not treated as independent.
- **A pack with SQL expressions, new hosts or boundary lines is never merged on the AI's judgment alone.** Security-critical changes need human review, and whether a territory is disputed cannot be decided by machine.

## 4. CI permissions and signing

- The check and the contract tests (where pull request code runs) run only on `pull_request`, with `contents: read` and no secrets. `pull_request_target` is not used.
- **Separate jobs**: the judging job builds plugins.gen.ts without packs and runs no pack code before the check (`check.ts` loads only packs that passed the code check, from the guarded copy). The samples and contract tests run in the next job, only when every check (including the template's) passed; that job builds plugins.gen.ts from the packs that passed and checks that it loaded only those.
- **Workflow basics**: `permissions: contents: read`, `actions/checkout` with `persist-credentials: false`, `uses:` pinned by SHA. A pull request that changes both packs (`plugins/`) and the checking code (`plugin-api/`, `.github/`) fails in the first step (an early, clear error; not a defense).
- **Shape of a pack repository** (`plugin-api/ci/README.md`): judging calls the core's reusable workflow `.github/workflows/pack-judge.yml` pinned by SHA; the checking code and lock come from the pinned core version, and only the pack's directory is taken from the pull request. The gate (the template's `review.yml`, `plugin-api/ci/gate.mjs`; on `workflow_run`, never checking out pull request code) reads the changed files through the API and treats a pull request touching `.github/`, `CODEOWNERS` or `.gitattributes` as L4 without trusting the artifact. It sets the level label `risk/L0` to `L4` and the required check-run `kazamap/risk` (at L2 and above it becomes success when a core reviewer listed in `plugin-api/ci/reviewers.json` approves the current head). The signing job (the template's `sign.yml`) confirms that every commit since the previous signature came from a pull request that passed `kazamap/risk`, then signs with KMS.
  - `kazamap/risk` is counted as a check made by GitHub Actions, but which workflow made it cannot be told apart. Anyone who can write to the repository could add a workflow on their own branch or tag that sets it, so a ruleset blocks creating branches other than main and all tags (tags only by the signing job), and maintainers too open pull requests from forks.
- Judging lives where a pull request cannot rewrite it (a reusable workflow in another repository, or a required workflow in a ruleset); the core is checked out from the target side or a pinned SHA; only `plugins/` is taken from the pull request. `npm ci` requires that the pull request does not touch `package-lock.json`.
- Changes to `.github/`, `CODEOWNERS` or `maintainers` in `kazamap-plugin.json` need a core reviewer's approval (maintainers cannot add themselves).
- A separate job signs each version that passed the check and was merged.

## 5. Official and community packs

| | Official packs | Community packs |
|---|---|---|
| Owner | A repository in the kazamap organization plus local maintainers | The author (outside the organization) |
| Pull requests | Accepted (by the levels in section 2) | Up to the author |
| Signature | Issued per version | None (no mark for passing only the machine check either) |
| Installing | Distribution repositories, placed in `plugins/` | Named in `KAZAMAP_PLUGINS_UNSIGNED=<id>`; the UI shows "not reviewed" |
| Listing | On the website and in the README | On the website, marked "not reviewed" |

## 6. Documents and reviewers

- A pack repository's `CONTRIBUTING.md` (template `plugin-api/template/CONTRIBUTING.md`): what is not accepted (L4), level labels and who reads them, DCO (`git commit -s`), and that the person who signs off is responsible for anything written with AI.
- **Until an external security audit, L3 pull requests from outside contributors are not accepted**; a maintainer writes the change from an issue.
