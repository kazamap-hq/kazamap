# CI and signing for pack repositories

Tools for running, in an official region pack's repository (inside kazamap's GitHub organization), the PR checks, the risk level, the
approval gate, the AI first-pass review and the review signature, and the steps for setting up the organization and a pack repository.

## Flow

```
PR ─┬─ check.yml (pull_request) ── calls the core's pack-judge.yml@<SHA>
    │     judge    judging (before any PR code runs) → artifact pack-judge (check.json, diff.patch, meta.json, summary.md)
    │     contract contract test (runs PR code; leaves no artifact)
    │
    ├─ review.yml (workflow_run; runs the default branch's version and does not check out PR code)
    │     gate  reads the changed files through the API → L4 if it touches .github/ etc., otherwise the artifact's level → label risk/Lx
    │           → check-run kazamap/risk (L0 and L1: success; L2 and above: success with a core reviewer's approval of the current head, otherwise left in progress)
    │     ai    Claude (Bedrock) and Gemini write findings as comments, using only the artifact (they do not approve)
    │
    └─ review-ping.yml (pull_request_review) ── a signal only → review.yml's gate looks at the approvals again

version in kazamap-plugin.json goes up on main ── sign.yml (environment sign; runs on a core reviewer's approval)
      sign_gate.mjs  checks that every commit since the last signature (tag v*) came from a PR that passed kazamap/risk
      sign.mjs       signs the contentHash of the git archive tree with KMS (Ed25519) → attaches kazamap-plugin.sig and a zip to release v<version>
```

- The judging code (`plugin-api/`) and the dependency lock come from a pinned SHA of the core. From the PR only the pack's directory is used
- A PR that rewrites `.github/` could turn the judging off, so the gate does not trust the artifact of a PR that touches `.github/`,
  `CODEOWNERS` or `.gitattributes` and makes it L4 (a core reviewer must approve; in CODEOWNERS, `.github/` also belongs to the core reviewers)
- The gate and the AI take only the judging job's artifact. They take nothing from the contract test job (which runs PR code)
- The pack's strings given to the AI are data wrapped in a delimiter that cannot be guessed, and the system prompt says not to follow
  instructions inside them. The AI's findings are used neither for the level nor for merging
- The signing job does not share keys with the judging job. It runs no PR code (it only reads files and computes a hash)

## Tools

| File | What it does |
|---|---|
| `../../.github/workflows/pack-judge.yml` | The reusable judging workflow (does not run in the core; workflow_call only) |
| `gate.mjs` | The gate (label and kazamap/risk). Samples for `DecideGate` and `ApprovedBy`: `harness/ci_cases.ts` |
| `sign_gate.mjs` | The check before signing (PRs and kazamap/risk) |
| `ai_review.mjs` | The AI first-pass review. `--dry-run` prints only the text it would send |
| `review-rules.md` | The rules pack pull requests are judged by; passed whole to the AI first-pass review (the default of `--design`) |
| `github.mjs` | GitHub REST and artifact extraction |
| `reviewers.json` | The core reviewers (GitHub logins): the people whose approvals the gate counts |
| `../sign.mjs`, `../signature.mjs`, `../trust.json` | Making and verifying signatures, and the trust table |

The template workflows are in `plugin-api/template/.github/` (and `template_import/`): `check.yml`, `review.yml`, `review-ping.yml`, `sign.yml`, `CODEOWNERS`.
`.gitattributes` has `* -text` to stop git's line ending conversion, because the signature's contentHash is over the files' bytes as they are.

## Setting up a pack repository

### 1. Pin the core version

- Set `uses: …/pack-judge.yml@<SHA>` and `kazamap-ref` in the template's `check.yml`, and `KAZAMAP_REF` in `review.yml` and `sign.yml`, to the same core SHA
  (the template has the placeholder `0000…`; the core repository name `kazamap-hq/kazamap` is also a placeholder)
- To move to a newer core, change the three places to the same SHA in a PR to the pack repository (a change to `.github/`, so L4: a core reviewer approves)

### 2. Teams and code owners

- Create the team `core-reviewers` (the core reviewers) in the organization, and a maintainers team for each pack
- Fix `@your-org/your-pack-maintainers` in `CODEOWNERS`. Make `coreReviewers` in `reviewers.json` the same people as `core-reviewers`
  (the gate counts through the API and does not read the team, because GITHUB_TOKEN cannot read team membership)

### 3. Ruleset (main)

In the repository's (or the organization's) ruleset, for main:

```json
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 1,
        "require_code_owner_review": true,
        "dismiss_stale_reviews_on_push": true,
        "require_last_push_approval": true,
        "required_review_thread_resolution": false
    } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [
          { "context": "pack / judge", "integration_id": 15368 },
          { "context": "pack / contract", "integration_id": 15368 },
          { "context": "kazamap/risk", "integration_id": 15368 }
        ]
    } }
  ]
}
```

- `integration_id: 15368` is GitHub Actions (a check with the same name from another App or a person does not count). Match the job names (`pack / judge`) to the real ones when you set this up
- `kazamap/risk` is set as a check-run (Checks API), not a commit status (Statuses API). Anyone with write access can set a status with their own PAT, and it is not clear
  that `integration_id` can narrow statuses. Only a GitHub App can create a check-run
- Allow only squash or merge commits (a rebase-merged commit sometimes cannot be tied to its PR through `/commits/{sha}/pulls`, which stops the check before signing)
- `bypass_actors` is empty (administrators do not bypass it either)
- Actions runs on a first-time contributor's PR start only after someone allows them by hand (the repository's default setting)

### 3b. Ruleset (branches other than main): block creation (maintainers also open PRs from forks)

```json
{
  "name": "no-branches",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~ALL"], "exclude": ["~DEFAULT_BRANCH"] } },
  "bypass_actors": [],
  "rules": [{ "type": "creation" }]
}
```

- **Why**: `kazamap/risk` counts as a check set by GitHub Actions (`integration_id: 15368`), but neither the ruleset nor `sign_gate.mjs` (`github-actions[bot]`)
  can tell which workflow set it. Someone with write access to the repository (a pack maintainer) could add a workflow to their own branch or tag and,
  with its GITHUB_TOKEN (`checks: write`), set a successful `kazamap/risk` on the head of another PR. That PR could then be merged at L2 or above without a core reviewer's
  approval, and it would also pass the check before signing.
  So the only workflows that run inside the repository are those on main (changes to `.github/` need a core reviewer's approval through CODEOWNERS).
  Workflows of a PR from a fork run with a read-only token, so they cannot set the check
- Maintainers and core reviewers alike open their usual changes as PRs from forks (nobody can create branches inside the repository)

### 4. Ruleset (tags)

- Block creation of **all tags** (`~ALL`), with only GitHub Actions in `bypass_actors` (the signing job creates the release tag `v<version>`).
  Pushing a tag can also run workflows (the workflows of the commit the tag points at), so block all tags, not just `v*`
- Also block deleting and updating `v*` tags (`deletion`, `update`; no bypass)

### 5. Environments

- `ai-review`: variables `AWS_ROLE_ARN` (a role that can only call Bedrock's `InvokeModel`/`Converse`), `AWS_REGION`, and if needed `KAZAMAP_AI_CLAUDE_MODEL` (default `global.anthropic.claude-sonnet-5-5`) and `KAZAMAP_AI_GEMINI_MODEL` (default `gemini-3.1-pro-preview`); secret `GEMINI_API_KEY`. Branch: main only
- `sign`: required reviewers = `core-reviewers`; branch: main only. Variables `AWS_ROLE_ARN`, `AWS_REGION`, `KMS_KEY_ID`, `KAZAMAP_SIGNING_KID`

### 6. AWS (KMS and OIDC)

- The KMS key: `KeySpec=ECC_NIST_EDWARDS25519`, `KeyUsage=SIGN_VERIFY`. In the key policy, allow `kms:Sign` and `kms:GetPublicKey` to the signing role only
- The signing role's trust policy: `token.actions.githubusercontent.com` with `aud=sts.amazonaws.com` and `sub=repo:<org>/<pack repo>:environment:sign` (list each pack repository). Its only permissions are the two above
- The AI role: `sub=repo:<org>/<pack repo>:environment:ai-review`. Its only permission is calling Bedrock (narrowed to the models).
  If the default Claude model is not available in your AWS account, set `KAZAMAP_AI_CLAUDE_MODEL` to one that is (for example `global.anthropic.claude-sonnet-4-6`)

### 7. Put the public key in the core (from here on, unsigned packs must be named)

```bash
node plugin-api/sign.mjs public-key --kms-key <ARN of the KMS key>
```

- Write the value to `keys.<kid>.x` in `plugin-api/trust.json` (kid is the same as `KAZAMAP_SIGNING_KID`; for example `kazamap-2027a`)
- **From the core version whose trust.json has at least one key, a pack without a signature goes into the build only when named in `KAZAMAP_PLUGINS_UNSIGNED`**.
  Before adding the key, make the first signatures of the official packs (jp, ja_jp, jp_crs, us). Name packs for the dev, golden and CI builds if they need them
- To change keys, add a new kid and give the old kid a `notAfter` (signatures made after that date do not pass)
- **When a key has leaked (or may have leaked)**, `notAfter` is not enough (`notAfter` is checked against the signature's `reviewedAt`, so the leaked key can make a signature with an earlier date).
  Remove that kid from `keys`, sign all official packs again with a new key, and then release the core version without the old kid (every signature by the old key becomes "a key that is not trusted")

### 8. The first signature

- The first signature has no previous signature tag, so it skips the PR check (commits moved from the monorepo did not go through PRs). It runs on the approval of
  the `sign` environment, after a core reviewer has looked at the contents

## Revocations and minimum versions

- When you release a version that fixes a vulnerability, set `minimumVersions.<id>` in `trust.json` to that version (older versions fail as "older than the minimum version"),
  and if needed add `{ "id", "version" | "contentHash", "reason" }` to `revoked`. Both ship with the core version (nothing is fetched over the network)
- A signature is valid for 400 days by default (`sign.mjs --days`). A version whose signature has expired is treated the same as an unsigned one

## Not checked yet

The tools have been run locally against the samples, and the AI first-pass review once; the GitHub and AWS setup above has not been run yet. Still to check:

- Running on GitHub (that the reusable workflow's artifact is attached to the calling run, the `workflow_run` payload, the job names in the ruleset)
- Signing with Ed25519 in KMS (locally, sign → verify → detecting a change has been run with a PEM key)
- Assumptions about GitHub's behaviour: when a check-run with the same name is created again, the ruleset and `filter=latest` see the last one; the `head_sha` of a `workflow_run` from `pull_request_review` is the PR's head (if it were the merge ref, the gate would skip every time and L2 and above would stay waiting for approval); `workflow_run.path` is exactly `.github/workflows/check.yml` (if `@refs/…` were appended, neither the gate nor the AI would do anything); compare's `files` stops at 300 (more is L4); a review made before the judging finishes gives a temporary failure; `git tag --sort=-v:refname` sorts `v1.0.0-rc1` as newer than `v1.0.0`; the target repository's `compare` works with the head SHA of a PR from a fork (the gate and the AI first-pass review use it)
- That `review.yml` can write on a PR from a fork
