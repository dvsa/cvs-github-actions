# Dependency Inventory

Builds a single, searchable view of the packages, runtimes, technologies and known vulnerabilities across a set of repositories, so that when a vulnerability is announced (e.g. "axios < 1.8.2" or "Node 18") you can see straight away which repositories are affected.

It is made up of:

| Part | Purpose |
| --- | --- |
| [`.github/workflows/dependency-inventory.yaml`](../.github/workflows/dependency-inventory.yaml) | Reusable workflow: resolves the repository list, scans them in a matrix and produces an `inventory.json` + `report.html` artifact |
| [`docusaurus`](./docusaurus/action.yaml) | Action that adds a searchable inventory page (and its data) to a Docusaurus site |
| [`scripts/local.mjs`](./scripts/local.mjs) | Run the same scan from your machine and get an HTML/PDF report |
| `resolve`, `scan`, `aggregate` | Internal actions used by the workflow |

## What is collected

Each repository is shallow-cloned (default branch) and scanned with:

- **[syft](https://github.com/anchore/syft)** (free, open source, Apache-2.0) – resolved package versions from lockfiles and manifests: npm/yarn/pnpm, pip/poetry/pipenv, Maven/Gradle, Go modules, NuGet, Composer, Gems, Cargo, GitHub Actions and more.
- **Runtime/technology detection** – `.nvmrc`/`.node-version`/`.python-version`/`.tool-versions`, `package.json` engines, Dockerfile/compose base images, Lambda runtimes (Serverless, SAM, Terraform, CDK), Terraform `required_version` and providers, `*-version` inputs in workflows, `go.mod`, Java/.NET/Python/PHP/Ruby versions.
- **[grype](https://github.com/anchore/grype)** (free, open source, Apache-2.0, no account) – matches the syft packages against known vulnerabilities from GitHub Security Advisories, NVD and OS feeds, enriched with [EPSS](https://www.first.org/epss/) exploit likelihood and the [CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) known-exploited list. Turn off with `vulnerabilities: false` / `--no-vulns`.
- **Dependabot alerts** – each open alert says whether the vulnerable package is a **direct** or **transitive** dependency and whether it's **runtime** or **development** only, for every ecosystem Dependabot supports (npm, Maven, Gradle, Composer, pip, Go, NuGet, …). They're matched to grype's findings by manifest path and package name. Repositories with Dependabot alerts **disabled** are called out explicitly – a warning on the overview and in the job summary, a Dependabot column in the repositories table, and a banner with an "Enable" link in the repository panel – since teams may not realise GitHub isn't watching them. Dependabot is optional for the scan itself: repositories with alerts disabled, or that the token can't read, show "Unknown" (the report and job summary list them with the reason), and if no repository's alerts can be read the labels and filters are hidden. Enable alerts (org settings → Code security) to fill the gaps. Turn off with `dependabot: false` / `--no-dependabot`.
- **GitHub metadata** – languages, default branch, commit scanned, last push, visibility.

Lockfile versions are what's actually installed; where only a manifest exists the version is the declared range.

## Prerequisites: access to the repositories

The default `GITHUB_TOKEN` can only read the calling repository, so give the workflow access to the others using **one** of:

1. **GitHub App (recommended)** – create an app on the organisation with repository permissions **Contents: Read**, **Metadata: Read** and **Dependabot alerts: Read** (optional – if the app doesn't have it the scan falls back to a token without it), install it on the repositories to scan, then pass `app-client-id` and the `INVENTORY_APP_PRIVATE_KEY` secret.
2. **Token** – a fine-grained PAT with the same read permissions, passed as the `INVENTORY_TOKEN` secret.

> [!WARNING]
> The inventory is a map of exactly which vulnerable versions you run, where. Publish it only to **private/internal** sites (e.g. private GitHub Pages) and keep the artifact retention short.

## Inputs

| Name | Description | Default |
| --- | --- | --- |
| `repositories` | Repositories separated by newlines, commas or spaces. Supports `repo`, `owner/repo`, globs (`cvs-svc-*`, `dvsa/*`), exclusions (`!cvs-svc-legacy-*`) and `#` comments | the `cvs-*-service` repositories, `cvs-tf` and `cvs-tf-data` |
| `owner` | Owner for entries without an `owner/` prefix | calling repository owner |
| `include-archived` | Include archived repositories when expanding globs | `false` |
| `batch-size` | Repositories per matrix job (raised automatically to stay under 256 jobs) | `10` |
| `max-parallel` | Matrix jobs running at once | `10` |
| `app-client-id` | Client ID of the GitHub App used to read repositories | |
| `artifact-name` | Name of the output artifact | `dependency-inventory` |
| `retention-days` | Retention of the output artifact | `30` |
| `runs-on` | Runner for all jobs | `ubuntu-latest` |
| `syft-version` | syft version | `v1.57.2` |
| `vulnerabilities` | Match packages against known vulnerabilities with grype | `true` |
| `grype-version` | grype version (its database is cached between runs) | `v0.122.1` |
| `dependabot` | Read open Dependabot alerts to label vulnerable packages direct/transitive and runtime/development | `true` |

### Secrets

| Name | Description |
| --- | --- |
| `INVENTORY_APP_PRIVATE_KEY` | Private key of the GitHub App given in `app-client-id` |
| `INVENTORY_TOKEN` | Alternative to a GitHub App |

### Outputs

| Name | Description |
| --- | --- |
| `artifact-name` | Name of the artifact containing `inventory.json`, `summary.md` and `report.html` |
| `repository-count` | Repositories in the inventory |
| `failed-count` | Repositories that could not be scanned (they are listed in the job summary and report) |

A partial failure produces a warning; the workflow only fails when no repository could be scanned.

## Usage

### Publish to a Docusaurus site

Mirrors the setup in `dvsa-software-development` (Docusaurus in `website/`, docs in `docs/`, GitHub Pages):

```yaml
name: Dependency Inventory

on:
  schedule:
    - cron: '0 6 * * 1-5'
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: dependency-inventory
  cancel-in-progress: true

jobs:
  inventory:
    uses: dvsa/cvs-github-actions/.github/workflows/dependency-inventory.yaml@develop
    with:
      app-client-id: ${{ vars.INVENTORY_APP_CLIENT_ID }}
      # Optional - defaults to the cvs-*-service repositories, cvs-tf and cvs-tf-data
      # repositories: |
      #   cvs-*-service
      #   cvs-svc-*
      #   !cvs-svc-legacy-*   # archived service
    secrets:
      INVENTORY_APP_PRIVATE_KEY: ${{ secrets.INVENTORY_APP_PRIVATE_KEY }}

  build:
    needs: inventory
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - name: 📦 Add Inventory Page
        uses: dvsa/cvs-github-actions/dependency-inventory/docusaurus@develop
        with:
          artifact-name: ${{ needs.inventory.outputs.artifact-name }}
          docs-path: docs/dependency-inventory
          static-path: website/static
          title: CVS dependency inventory

      - uses: actions/setup-node@v7
        with:
          node-version-file: website/.nvmrc
          cache: npm
          cache-dependency-path: website/package-lock.json

      - run: npm ci && npm run build
        working-directory: website

      - uses: actions/upload-pages-artifact@v5
        with:
          path: website/build

  deploy:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      pages: write
      id-token: write
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v5
```

The page has three tabs – **Packages** (filter by name, version range, type and repository), **Runtimes & technologies** and **Repositories** – and the filters are kept in the URL so a search can be shared, e.g. `/dependency-inventory?q=axios&v=<1.8.2`.

The Docusaurus action copies the page into `<docs-path>` (the component lives in `<docs-path>/_dependency-inventory`, which Docusaurus ignores as a doc) and `inventory.json` into `<static-path>/<data-path>`. These are generated files – don't commit them.

### Without Docusaurus

Every run's artifact contains `report.html`, a self-contained page (no server needed) with the same package search and printable runtime/repository tables, plus `summary.md` in the job summary (which also lists severity totals and known-exploited advisories).

### Vulnerabilities in the report

`report.html` adds:

- **Fix first** – known-exploited advisories, then grype's risk score (EPSS likelihood × severity) – and a **most exposed repositories** chart.
- **Vulnerabilities** explorer – search by CVE/GHSA/package/`package@version`, filter by severity, repository, fix availability, known-exploited, dependency (direct/transitive/unknown), scope (runtime/development) and where it was found (App, CI, Docs, Scripts, Tests, Infra – based on the file path), sort by priority/risk/EPSS/CVSS, and export the filtered list as CSV.
- **Drill-down** – click any advisory or repository to open a side panel: description, CVSS/EPSS/risk, KEV details, every affected package version → fixed version, repository and file (linked to the scanned commit on GitHub) with a Direct/Transitive/Dev badge and links to the Dependabot alerts, fix hints for direct vs transitive dependencies, and references. Panels have shareable links (`report.html#vuln=CVE-2025-30066`, `#repo=dvsa%2Fcvs-defects-service`) and support back/Esc.

Matches are by package version, not reachability – a finding in a docs site's lockfile or a dev dependency is lower risk than one in the deployed app, which is what the "found in" tag helps with. The Docusaurus page does not show vulnerabilities yet; link to or host `report.html` for those.

### Version range syntax

Used by the version filter in both the Docusaurus page and `report.html`:

| Example | Matches |
| --- | --- |
| `<1.8.2`, `>=2 <3` | Comparators (space = AND) |
| `^4.17`, `~1.2`, `~> 5.0` | npm caret/tilde and Terraform pessimistic constraints |
| `18.x`, `18` | Any 18.x.y |
| `1.2.0 - 1.4` | Hyphen ranges (inclusive) |
| `<16 \|\| 18.x` | Either range |
| `alpine` | Text without digits matches as a substring |

## Running locally

Generates `inventory.json`, `summary.md`, `report.html` and (optionally) `report.pdf` from your machine. You need Node 20+, `git`, [syft](https://github.com/anchore/syft#installation) (`brew install syft`) and either the `gh` CLI logged in or a `GH_TOKEN`. Vulnerabilities are included when [grype](https://github.com/anchore/grype#installation) is installed (`brew install grype`); the first run downloads its database (~100 MB).

```shell
git clone https://github.com/dvsa/cvs-github-actions.git
node cvs-github-actions/dependency-inventory/scripts/local.mjs \
  --repos 'cvs-svc-*,cvs-tsk-*,!cvs-svc-legacy-*' \
  --owner dvsa \
  --out ./inventory-report \
  --pdf
open ./inventory-report/report.html
```

| Option | Description | Default |
| --- | --- | --- |
| `--repos` | Same syntax as the `repositories` input | |
| `--owner` | Owner for entries without `owner/` | `dvsa` |
| `--out` | Output directory | `dependency-inventory-report` |
| `--title` | Report title | `Dependency inventory` |
| `--pdf` | Also print the report to PDF with a local Chrome/Chromium/Edge (`CHROME_PATH` to override) | `false` |
| `--include-archived` | Include archived repositories | `false` |
| `--concurrency` | Repositories scanned at once | `6` |
| `--syft` | Path to syft (or set `SYFT`) | `syft` |
| `--grype` | Path to grype (or set `GRYPE`) | `grype` |
| `--no-vulns` | Skip the vulnerability scan | `false` |
| `--no-dependabot` | Don't read Dependabot alerts (direct/transitive labels) | `false` |

The PDF contains the overview, the known-exploited/critical/high advisories, and the runtime/technology and repository tables; use the HTML report (or `inventory.json`) for package search and vulnerability drill-down.

## Fixing vulnerabilities

`scripts/fix.mjs` clones each repository with `gh`, fixes npm vulnerabilities on a branch, runs the tests and (with `--push`) opens a **draft PR**. Requires `gh` (authenticated), `npm` and `grype`.

```sh
# Dry run: commits locally in ./dependency-fixes/<repo>, nothing is pushed
node dependency-inventory/scripts/fix.mjs --repos 'cvs-*-service' --severity high

# Review dependency-fixes/results/<repo>.md, then push and open draft PRs
node dependency-inventory/scripts/fix.mjs --repos 'cvs-*-service' --severity high --push
```

For each npm project with grype findings, it:

1. runs `npm audit fix --package-lock-only --ignore-scripts` (never `--force`);
2. bumps vulnerable direct dependencies within their current major and adds `overrides` for vulnerable transitive packages;
3. runs `npm ci` + `npm test` on the branch **and** the default branch, so failures that already happen on the default branch aren't blamed on the fix;
4. re-scans with grype and writes what was fixed and what's still open (major upgrades, unfixable, non-npm) into the PR description.

The branch defaults to `security/dependency-fixes-YYYY-MM-DD` (`--branch` to override). Re-running reuses the checkout and updates the same branch/PR, so manual commits on the branch are kept. Notes in `dependency-fixes/notes/<repo>.md` are added to the PR description. Run `node dependency-inventory/scripts/fix.mjs --help` for all options; `dependency-fixes/` is git-ignored.

| Status | Meaning |
| --- | --- |
| `fixed` | All in-scope findings resolved, tests OK |
| `partial` | Some resolved; the rest need a major upgrade or have no fix |
| `failing-tests` | Tests newly fail; not pushed unless `--allow-failing` |
| `no-change` / `nothing-to-fix` | Nothing could be changed / nothing to fix |

### Agent skill

[`.agents/skills/fix-dependency-vulnerabilities`](../.agents/skills/fix-dependency-vulnerabilities/SKILL.md) tells a coding agent to run the script first, then handle what it couldn't (major upgrades with code changes, Maven/Composer/pip/Go/Terraform), commit on the same branch, add notes and re-run. Agents that read skills from elsewhere can use a symlink, e.g. `ln -s ../.agents/skills .claude/skills` or `.github/skills`.

## Notes

- Actions are referenced at `@develop`, so a caller pinning the workflow to another ref still runs `develop`'s scan scripts.
- Only the default branch is scanned.
- Git credentials are passed via environment variables and redacted from errors; they never appear in the command line or outputs.
- Scripts have no npm dependencies. Run the tests with `node --test dependency-inventory/scripts/test/*.test.mjs`.

### inventory.json (schemaVersion 1)

```jsonc
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-07T12:00:00.000Z",
  "source": { "repository": "dvsa/…", "workflow": "…", "runId": "…", "runUrl": "…" },
  "repos": [{ "name": "dvsa/cvs-svc-defects", "url": "…", "defaultBranch": "develop", "commit": "…", "pushedAt": "…",
              "archived": false, "visibility": "private", "languages": ["TypeScript"],
              "runtimes": [{ "type": "runtime", "name": "node", "version": "18.*", "paths": [".nvmrc"] }],
              "packageCount": 278, "error": null, "scannedAt": "…",
              "vulnerabilities": { "scanned": true, "error": null,
                                   "counts": { "Critical": 1, "High": 4, "Medium": 2, "Low": 0, "Negligible": 0, "Unknown": 0, "kev": 0, "fixable": 7, "total": 7 } },
              "dependabot": { "scanned": true, "error": null, "alerts": 3 } }],
  "paths": ["package-lock.json"],
  "packages": [{ "type": "npm", "name": "lodash", "versions": { "4.17.20": [[0, 0]] },
                 "advisories": { "4.17.20": [[0, "fixed", "4.17.21"]] },
                 "relationships": { "4.17.20": [[0, 0, "transitive", "runtime", 42]] } }],
  "advisories": [{ "id": "GHSA-35jh-r3h4-6jhm", "aliases": ["CVE-2021-23337"], "severity": "High", "title": "…", "description": "…",
                   "cvss": 7.2, "epss": 0.0123, "epssPercentile": 0.85, "risk": 9.1, "kev": null, "cwes": ["CWE-94"], "urls": ["…"] }],
  "vulnerabilityDb": "2026-12-07T06:29:24Z"
}
```

`packages[].versions[version]` is a list of `[repoIndex, ...pathIndexes]` into `repos` and `paths`. `packages[].advisories[version]` is a list of `[advisoryIndex, fixState, ...fixVersions]` into `advisories`; it applies to every repository using that version whose `vulnerabilities.scanned` is true. `packages[].relationships[version]` is a list of `[repoIndex, pathIndex, relationship, scope, ...dependabotAlertNumbers]` from Dependabot (`relationship` is `direct`, `transitive`, `unknown` or `inconclusive`; `scope` is `runtime`, `development` or `null`) – only packages with an open alert have one. `repos[].dependabot` is present when alerts were requested; its `status` is `enabled`, `disabled`, `no-access`, `unavailable` or `error`. `kev` is `{ dateAdded, dueDate, ransomware, requiredAction }` for known-exploited advisories. Runtime `type` is one of `runtime`, `lambda`, `container`, `tooling`, `terraform-provider` or `ci`.
