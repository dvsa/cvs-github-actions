---
name: fix-dependency-vulnerabilities
description: Fixes known vulnerable dependencies across GitHub repositories and opens one draft PR per repository, using dependency-inventory/scripts/fix.mjs for the mechanical work (npm audit fix, version bumps, overrides, test comparison) and the agent for what it can't do (major upgrades, newly failing tests, non-npm ecosystems). Use when the user wants to fix, patch, remediate or raise PRs for vulnerabilities, CVEs/GHSAs, grype or Dependabot findings, or the dependency inventory report.
---

# Fix dependency vulnerabilities

The script does the safe, repeatable part; you handle what it leaves in `results.json`. Run commands from the
`cvs-github-actions` checkout. Requires `gh` (logged in), `npm` and `grype`.

## Quick start

```bash
node dependency-inventory/scripts/fix.mjs --repos cvs-outbox-service --severity high          # dry run: commits locally
node dependency-inventory/scripts/fix.mjs --repos cvs-outbox-service --severity high --push   # + push, draft PR
```

Options: `--branch <name>` (default `security/dependency-fixes-YYYY-MM-DD`; an existing branch/PR is updated),
`--severity low|medium|high|critical`, `--workdir` (default `./dependency-fixes`), `--verify test|install|none`,
`--test-command '<cmd>'`, `--allow-failing`. `node dependency-inventory/scripts/fix.mjs --help` lists everything.

## Workflow

- [ ] 1. **Agree scope** with the user: repositories (globs work: `'cvs-*-service'`), minimum severity, branch name.
- [ ] 2. **Dry run** without `--push`. Each repository is cloned to `<workdir>/<repo>` on the branch, fixed, tested
      before/after and committed locally. Read `<workdir>/results.json` and summarise per repository: status,
      before → after counts, and the `outstanding` lists.
- [ ] 3. **Work through what's left**, one repository at a time, inside `<workdir>/<repo>` (see below). Commit each
      change yourself with a conventional message (`fix(deps): …`). Leave the tree clean – the script refuses to
      run on uncommitted changes.
- [ ] 4. **Explain** anything non-obvious in `<workdir>/notes/<repo>.md` (it's appended to the PR description):
      upgrades you made by hand, code changes they needed, and what you couldn't fix and why.
- [ ] 5. **Re-run the same command** to re-scan, re-test and refresh the PR description. It reuses the checkout and
      the default-branch test baseline.
- [ ] 6. **Ask before `--push`.** Then run with `--push` and report each PR URL, its status and what's still open.

## Handling each status

| Status | Meaning | What to do |
| --- | --- | --- |
| `fixed` | Nothing in scope left | Nothing – ready to push |
| `partial` | Some findings remain | Work through `outstanding` (below) |
| `failing-tests` | Tests fail that pass on the default branch; won't push | Read the new failures in `verification` and `<workdir>/logs/<repo>.log`; fix the code (not the test, unless the upgrade legitimately changed behaviour) |
| `no-change` | Findings exist but nothing could be changed automatically | Same as `partial` |
| `nothing-to-fix` / `error` | Clean, or the run failed | Report the error |

`outstanding` lists:

- **`major`** – no semver-compatible fix. Run `npm ci` then `npm ls <pkg>` / `npm explain <pkg>` to find which direct
  dependency pulls it in. Prefer upgrading that parent (check `npm view <parent> versions` and its changelog) over
  forcing the package. Only add a major override (`"pkg@<version>": "^<fix>"` in `overrides`) when the parent's usage
  is compatible – check the package's breaking changes. Run `npm install`, then the tests.
- **`skipped`** – the reason says why (existing nested override, nested copy of a direct dependency, `file:`/git spec,
  or npm couldn't resolve). Make the change by hand if it's safe.
- **`unfixable`** – no fixed version exists. Don't change anything; list it in the notes (mitigation, or remove the
  dependency if it's unused).
- **`otherEcosystems`** – Maven/Gradle (`pom.xml` / `build.gradle`, `dependencyManagement` for transitive), Composer
  (`composer update <pkg> --with-dependencies`), pip (`requirements*.txt` / `pyproject.toml`), Go (`go get pkg@v`),
  Terraform providers (`required_providers`, then `terraform init -upgrade`). Bump to the fixed version and run that
  ecosystem's tests if you can.

## Rules

- Never use `npm audit fix --force`, push to a default branch, force-push, merge PRs, or skip hooks on your own commits.
- Keep PRs as drafts. Stop after two failed attempts on one package; record it in the notes and move on.
- Integration tests that need databases/services often fail locally on the default branch too – the script
  only treats **new** failures as regressions. CI on the PR is the final check.
- Report results as a short table: repository, status, before → after (critical/high), PR link, what needs a human.
