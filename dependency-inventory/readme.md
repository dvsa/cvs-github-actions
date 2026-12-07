# Dependency Inventory

Builds a single, searchable view of the packages, runtimes and technologies used across a set of repositories, so that when a vulnerability is announced (e.g. "axios < 1.8.2" or "Node 18") you can see straight away which repositories are affected.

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
- **GitHub metadata** – languages, default branch, commit scanned, last push, visibility.

Lockfile versions are what's actually installed; where only a manifest exists the version is the declared range.

## Prerequisites: access to the repositories

The default `GITHUB_TOKEN` can only read the calling repository, so give the workflow access to the others using **one** of:

1. **GitHub App (recommended)** – create an app on the organisation with repository permissions **Contents: Read** and **Metadata: Read**, install it on the repositories to scan, then pass `app-client-id` and the `INVENTORY_APP_PRIVATE_KEY` secret.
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

Every run's artifact contains `report.html`, a self-contained page (no server needed) with the same package search and printable runtime/repository tables, plus `summary.md` in the job summary.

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

Generates `inventory.json`, `summary.md`, `report.html` and (optionally) `report.pdf` from your machine. You need Node 20+, `git`, [syft](https://github.com/anchore/syft#installation) (`brew install syft`) and either the `gh` CLI logged in or a `GH_TOKEN`.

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

The PDF contains the runtime/technology and repository tables; use the HTML report (or `inventory.json`) for full package search.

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
              "packageCount": 278, "error": null, "scannedAt": "…" }],
  "paths": ["package-lock.json"],
  "packages": [{ "type": "npm", "name": "lodash", "versions": { "4.17.21": [[0, 0]] } }]
}
```

`packages[].versions[version]` is a list of `[repoIndex, ...pathIndexes]` into `repos` and `paths`. Runtime `type` is one of `runtime`, `lambda`, `container`, `tooling`, `terraform-provider` or `ci`.
