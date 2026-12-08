#!/usr/bin/env node
/**
 * Fixes known vulnerabilities in npm projects and (with --push) opens one draft pull request per repository.
 *
 *   node dependency-inventory/scripts/fix.mjs --repos 'cvs-*-service' [--severity high] [--branch name] [--push]
 *
 * Per repository: clone with gh into --workdir, create the branch, scan with grype, run `npm audit fix`, bump direct
 * dependencies / add version-scoped overrides for transitive ones that have a semver-compatible fix, re-scan, run
 * `npm ci` + tests before and after (so failures that already exist on the default branch don't count), commit, and
 * with --push push and open or update a draft PR. Anything it can't fix (major upgrades, other ecosystems, failing
 * tests) is listed in results.json and the PR body for a person or agent to pick up – re-running reuses the checkout.
 *
 * Requires git, gh (logged in), npm and grype.
 */
import { spawn } from 'node:child_process';
import { existsSync, promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
	BRANCH_PREFIX,
	commitMessage,
	compareVerification,
	countFindings,
	defaultBranchName,
	failureSignature,
	grypeFindings,
	planHasChanges,
	planNpmProject,
	renderPrBody,
	severitiesFrom,
	updateManifest,
	VERIFICATION_OK,
} from './lib/fix.mjs';
import { listOwnerRepos, parseEntries, resolveRepositories } from './lib/resolve.mjs';

const { values: args } = parseArgs({
	options: {
		repos: { type: 'string' },
		owner: { type: 'string', default: 'dvsa' },
		branch: { type: 'string' },
		severity: { type: 'string', default: 'low' },
		workdir: { type: 'string', default: 'dependency-fixes' },
		verify: { type: 'string', default: 'test' },
		'test-command': { type: 'string' },
		push: { type: 'boolean', default: false },
		'allow-failing': { type: 'boolean', default: false },
		'no-audit-fix': { type: 'boolean', default: false },
		concurrency: { type: 'string', default: '1' },
		'include-archived': { type: 'boolean', default: false },
		grype: { type: 'string', default: process.env.GRYPE || 'grype' },
		help: { type: 'boolean', short: 'h', default: false },
	},
});

const USAGE = `Usage: node fix.mjs --repos <list> [--branch name] [--severity low|medium|high|critical] [--push] [options]

  --repos           Repositories/globs separated by commas or spaces, e.g. 'cvs-*-service,!cvs-config-service'
  --branch          Branch to commit to (default ${BRANCH_PREFIX}-YYYY-MM-DD); an existing branch/PR is updated
  --severity        Lowest severity to fix (default low – everything with a fix)
  --push            Push and open/update a draft PR. Without it, changes are only committed in --workdir
  --workdir         Where checkouts, logs and results.json go (default ./dependency-fixes); re-runs reuse checkouts
  --verify          test (default: npm ci + tests, compared with the default branch) | install | none
  --test-command    Test command run in each npm project (default: npm run test --if-present)
  --allow-failing   Push even when tests newly fail (the PR is marked as failing)
  --no-audit-fix    Skip \`npm audit fix\`; only apply targeted bumps/overrides
  --concurrency     Repositories processed at once (default 1)

Notes in <workdir>/notes/<repo>.md are added to that repository's PR description.`;

const TIMEOUT_MS = 20 * 60 * 1000;
const NPM_ENV = { HUSKY: '0', CI: 'true', npm_config_fund: 'false', npm_config_update_notifier: 'false' };

/** Runs a command, appending its output to the repository log. Rejects on a non-zero exit unless allowFail. */
function run(command, argv, { cwd, log, env = {}, allowFail = false, input, timeout = TIMEOUT_MS }) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, argv, { cwd, env: { ...process.env, ...env }, timeout });
		let output = '';
		child.stdout.on('data', (chunk) => (output += chunk));
		child.stderr.on('data', (chunk) => (output += chunk));
		if (input !== undefined) child.stdin.end(input);
		else child.stdin.end();
		child.on('error', reject);
		child.on('close', async (code) => {
			await log?.(`$ ${[command, ...argv].join(' ')}${cwd ? `  (in ${cwd})` : ''}\n${output}${output.endsWith('\n') || !output ? '' : '\n'}[exit ${code}]\n`);
			if (code !== 0 && !allowFail) {
				const last = output.trim().split('\n').filter(Boolean).slice(-3).join(' | ');
				reject(new Error(`${command} ${argv[0]} failed (exit ${code})${last ? `: ${last}` : ''}`));
			} else resolve({ code, output });
		});
	});
}

/** Copies the repository's own files (tracked + new, not ignored) so grype doesn't walk node_modules. */
async function snapshotWorkingTree(dir, target, log) {
	const { output } = await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: dir });
	for (const file of output.split('\0').filter(Boolean)) {
		const source = path.join(dir, file);
		const stat = await fs.lstat(source).catch(() => null);
		if (!stat?.isFile()) continue; // deleted files, submodules
		await fs.mkdir(path.dirname(path.join(target, file)), { recursive: true });
		await fs.copyFile(source, path.join(target, file));
	}
	await log(`snapshot of ${dir} → ${target}\n`);
}

async function scanFindings(grype, snapshot, log) {
	const report = `${snapshot}.grype.json`;
	await run(grype, [`dir:${snapshot}`, '--quiet', '--output', 'json', '--file', report], {
		log,
		env: { GRYPE_CHECK_FOR_APP_UPDATE: 'false', GRYPE_DB_AUTO_UPDATE: 'false' },
	});
	const findings = grypeFindings(JSON.parse(await fs.readFile(report, 'utf8')), [snapshot, realpathSync(snapshot)]);
	await fs.rm(report, { force: true });
	return findings;
}

/** Whether `npm ci` would accept the lockfile (a dry run checks package.json and package-lock.json agree, without installing). */
async function lockfileInSync(cwd, log) {
	return (await run('npm', ['ci', '--dry-run', '--ignore-scripts', '--no-audit'], { cwd, log, env: NPM_ENV, allowFail: true })).code === 0;
}

async function verifyProject(cwd, mode, testCommand, log) {
	const install = await run('npm', ['ci', '--no-audit'], { cwd, log, env: NPM_ENV, allowFail: true });
	if (install.code !== 0) return { ok: false, signature: ['npm ci failed'], output: install.output };
	if (mode === 'install') return { ok: true, signature: [] };
	const test = testCommand ? await run('sh', ['-c', testCommand], { cwd, log, env: NPM_ENV, allowFail: true }) : await run('npm', ['run', 'test', '--if-present'], { cwd, log, env: NPM_ENV, allowFail: true });
	return { ok: test.code === 0, signature: failureSignature(test.output) };
}

const readJson = async (file, fallback) => JSON.parse(await fs.readFile(file, 'utf8').catch(() => JSON.stringify(fallback)));

/** Keeps earlier runs' changes in the PR description when a re-run (e.g. after an agent's fix) changes nothing new. */
function mergeProjects(previous = [], current) {
	const byDir = new Map(previous.map((project) => [project.dir, project]));
	for (const project of current) {
		const old = byDir.get(project.dir);
		if (!old) {
			byDir.set(project.dir, project);
			continue;
		}
		const merge = (key, id) => [...new Map([...old.plan[key], ...project.plan[key]].map((entry) => [id(entry), entry])).values()];
		byDir.set(project.dir, {
			dir: project.dir,
			auditFix: old.auditFix || project.auditFix,
			plan: {
				...project.plan,
				bumps: merge('bumps', (entry) => entry.name),
				overrides: merge('overrides', (entry) => entry.key),
			},
		});
	}
	return [...byDir.values()];
}

async function processRepository(repository, ctx) {
	const name = repository.split('/')[1];
	const dir = path.join(ctx.workdir, name);
	const logFile = path.join(ctx.workdir, 'logs', `${name}.log`);
	const stateFile = path.join(ctx.workdir, 'state', `${name}.json`);
	const log = (text) => fs.appendFile(logFile, text);
	const git = (argv, options = {}) => run('git', argv, { cwd: dir, log, ...options });
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), `dependency-fix-${name}-`));
	const result = { repository, branch: ctx.branch, dir, log: logFile, status: 'error', warnings: [] };
	await log(`\n===== ${new Date().toISOString()} ${repository} → ${ctx.branch}\n`);

	try {
		if (existsSync(path.join(dir, '.git'))) {
			const dirty = (await git(['status', '--porcelain'])).output.trim();
			if (dirty) throw new Error(`${dir} has uncommitted changes – commit or discard them, then re-run`);
			await git(['fetch', '--quiet', 'origin']);
		} else {
			await run('gh', ['repo', 'clone', repository, dir, '--', '--filter=blob:none', '--quiet'], { cwd: ctx.workdir, log });
		}
		await git(['remote', 'set-head', 'origin', '--auto'], { allowFail: true });
		const defaultBranch = (await git(['rev-parse', '--abbrev-ref', 'origin/HEAD'])).output.trim().replace(/^origin\//, '');
		const base = `origin/${defaultBranch}`;
		result.defaultBranch = defaultBranch;
		const localBranch = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${ctx.branch}`], { allowFail: true })).code === 0;
		const remoteBranch = (await git(['ls-remote', '--exit-code', '--heads', 'origin', ctx.branch], { allowFail: true })).code === 0;
		if (localBranch) {
			await git(['checkout', '--quiet', ctx.branch]);
			if (remoteBranch) await git(['pull', '--quiet', '--ff-only', 'origin', ctx.branch]);
		} else if (remoteBranch) {
			await git(['fetch', '--quiet', 'origin', `${ctx.branch}:refs/remotes/origin/${ctx.branch}`]);
			await git(['checkout', '--quiet', '-b', ctx.branch, '--track', `origin/${ctx.branch}`]);
		} else {
			await git(['checkout', '--quiet', '--no-track', '-b', ctx.branch, base]);
		}
		const baseCommit = (await git(['rev-parse', base])).output.trim();
		const state = await readJson(stateFile, {});
		const atBase = (await git(['rev-parse', 'HEAD'])).output.trim() === baseCommit;

		// "Before" is always the default branch, so re-runs on an existing branch still report the full improvement.
		const baseSnapshot = path.join(scratch, 'base');
		await fs.mkdir(baseSnapshot);
		if (atBase) await snapshotWorkingTree(dir, baseSnapshot, log);
		else await run('sh', ['-c', `git archive --format=tar ${baseCommit} | tar -x -C "${baseSnapshot}"`], { cwd: dir, log });
		const before = await scanFindings(ctx.grype, baseSnapshot, log);
		const current = atBase ? before : await scanFindings(ctx.grype, await snapshot('current'), log);

		async function snapshot(label) {
			const target = path.join(scratch, `${label}-${Date.now()}`);
			await fs.mkdir(target);
			await snapshotWorkingTree(dir, target, log);
			return target;
		}

		const inScope = (finding) => ctx.severities.includes(finding.severity);
		const lockfiles = (await git(['ls-files', '--', '*package-lock.json'])).output
			.split('\n')
			.filter((file) => file && !file.includes('node_modules/'));
		const projects = lockfiles.map((lockfile) => ({ dir: path.dirname(lockfile) === '.' ? '' : path.dirname(lockfile), lockfile }));
		const targets = projects.filter((project) => current.some((finding) => inScope(finding) && finding.type === 'npm' && finding.path === project.lockfile));

		for (const project of projects) {
			const nvmrc = await fs.readFile(path.join(dir, project.dir, '.nvmrc'), 'utf8').catch(() => null);
			if (nvmrc && Number.parseInt(nvmrc.replace(/^v/, ''), 10) !== Number.parseInt(process.versions.node, 10)) {
				result.warnings.push(`${project.dir || 'root'}: .nvmrc wants Node ${nvmrc.trim()}, running ${process.versions.node}`);
			}
		}

		const changedProjects = [];
		for (const project of targets) {
			const cwd = path.join(dir, project.dir);
			const lockBefore = await fs.readFile(path.join(cwd, 'package-lock.json'), 'utf8');
			// npm audit fix can unlock further fixes on a second pass, so repeat until the lockfile settles.
			for (let pass = 0, previous = lockBefore; !ctx.noAuditFix && pass < 3; pass++) {
				await run('npm', ['audit', 'fix', '--package-lock-only', '--ignore-scripts'], { cwd, log, env: NPM_ENV, allowFail: true });
				const next = await fs.readFile(path.join(cwd, 'package-lock.json'), 'utf8');
				if (next === previous) break;
				previous = next;
			}
			// npm audit fix --package-lock-only can leave the lockfile out of sync with package.json (npm ci then refuses it):
			// let npm repair it, and drop the audit fix for this project if it can't.
			if (!(await lockfileInSync(cwd, log))) {
				await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit'], { cwd, log, env: NPM_ENV, allowFail: true });
				if (!(await lockfileInSync(cwd, log))) {
					await fs.writeFile(path.join(cwd, 'package-lock.json'), lockBefore);
					result.warnings.push(`${project.dir || 'root'}: npm audit fix left an inconsistent lockfile, so it was reverted`);
				}
			}
			project.auditFix = (await fs.readFile(path.join(cwd, 'package-lock.json'), 'utf8')) !== lockBefore;
		}
		const middle = targets.length ? await scanFindings(ctx.grype, await snapshot('audit-fixed'), log) : [];
		for (const project of targets) {
			const cwd = path.join(dir, project.dir);
			const manifestFile = path.join(cwd, 'package.json');
			const lockFile = path.join(cwd, 'package-lock.json');
			const manifestText = await fs.readFile(manifestFile, 'utf8');
			const lockText = await fs.readFile(lockFile, 'utf8');
			project.plan = planNpmProject({ lockfile: project.lockfile, findings: middle, manifest: JSON.parse(manifestText), lock: JSON.parse(lockText), severities: ctx.severities });
			if (planHasChanges(project.plan)) {
				await fs.writeFile(manifestFile, updateManifest(manifestText, project.plan));
				const install = await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit'], { cwd, log, env: NPM_ENV, allowFail: true });
				if (install.code !== 0 || !(await lockfileInSync(cwd, log))) {
					await fs.writeFile(manifestFile, manifestText);
					await fs.writeFile(lockFile, lockText);
					const reason = `npm couldn't resolve the change (${install.output.trim().split('\n').find((line) => /ERR/.test(line)) ?? `exit ${install.code}`})`;
					project.plan.skipped.push(...[...project.plan.bumps, ...project.plan.overrides].map((entry) => ({ ...entry, reason })));
					project.plan.bumps = [];
					project.plan.overrides = [];
				}
			}
			if (project.auditFix || planHasChanges(project.plan)) changedProjects.push(project);
		}
		const after = changedProjects.length ? await scanFindings(ctx.grype, await snapshot('fixed'), log) : current;

		// Verify every npm project that differs from the default branch – including earlier runs' and an agent's changes.
		const diffFiles = (await git(['diff', '--name-only', baseCommit, '--'])).output.split('\n').filter(Boolean);
		const toVerify = projects.filter((project) => diffFiles.some((file) => file === project.lockfile || file === path.join(project.dir, 'package.json')));
		const verification = [];
		if (ctx.verify !== 'none' && toVerify.length) {
			const command = ctx.testCommand ?? 'npm run test --if-present';
			let baseline = state.baseCommit === baseCommit && ctx.verify === state.verify ? (state.baseline ?? {}) : {};
			const missing = ctx.verify === 'test' ? toVerify.filter((project) => !(project.dir in baseline)) : [];
			if (missing.length) {
				const worktree = path.join(scratch, 'baseline');
				await git(['worktree', 'add', '--quiet', '--detach', worktree, baseCommit]);
				try {
					for (const project of missing) {
						const outcome = await verifyProject(path.join(worktree, project.dir), ctx.verify, ctx.testCommand, log);
						baseline = { ...baseline, [project.dir]: { ok: outcome.ok, signature: outcome.signature } };
					}
				} finally {
					await git(['worktree', 'remove', '--force', worktree], { allowFail: true });
				}
			}
			state.baseCommit = baseCommit;
			state.verify = ctx.verify;
			state.baseline = baseline;
			for (const project of toVerify) {
				const outcome = await verifyProject(path.join(dir, project.dir), ctx.verify, ctx.testCommand, log);
				const comparison = ctx.verify === 'test' ? compareVerification(baseline[project.dir], outcome) : outcome.ok ? { status: 'passed' } : { status: 'failed', detail: 'npm ci failed' };
				verification.push({ dir: project.dir, command: ctx.verify === 'test' ? command : 'npm ci', result: comparison });
			}
		}

		if (changedProjects.length) {
			await git(['add', '--', ':(glob)**/package.json', ':(glob)**/package-lock.json']);
			if ((await git(['diff', '--cached', '--quiet'], { allowFail: true })).code === 1) {
				await git(['commit', '--quiet', '--no-verify', '-F', '-'], { input: commitMessage(current, after, changedProjects), env: { HUSKY: '0' } });
			}
		}

		// Changes accumulate across runs; outstanding work (major/skipped/unfixable) always reflects the latest scan.
		const targetDirs = new Set(targets.map((project) => project.dir));
		state.projects = mergeProjects(
			(state.projects ?? []).map((project) => (targetDirs.has(project.dir) ? project : { ...project, plan: { ...project.plan, major: [], skipped: [], unfixable: [] } })),
			targets.map(({ dir: projectDir, auditFix, plan }) => ({ dir: projectDir, auditFix, plan })),
		);
		const npmLockfiles = new Set(lockfiles);
		const afterInScope = after.filter(inScope);
		const beforeInScope = before.filter(inScope);
		const otherFindings = afterInScope.filter((finding) => !(finding.type === 'npm' && npmLockfiles.has(finding.path)));
		const ahead = Number((await git(['rev-list', '--count', `${baseCommit}..HEAD`])).output.trim());
		const failing = verification.some((entry) => !VERIFICATION_OK.has(entry.result.status));

		Object.assign(result, {
			before: countFindings(beforeInScope),
			after: countFindings(afterInScope),
			commits: ahead,
			verification,
			outstanding: {
				major: state.projects.flatMap((project) => project.plan.major.map((entry) => ({ ...entry, project: project.dir }))),
				skipped: state.projects.flatMap((project) => project.plan.skipped.map((entry) => ({ ...entry, project: project.dir }))),
				unfixable: state.projects.flatMap((project) => project.plan.unfixable.map((entry) => ({ ...entry, project: project.dir }))),
				otherEcosystems: [...new Set(otherFindings.map((finding) => `${finding.type} ${finding.name}@${finding.version} (${finding.path})`))],
			},
		});
		result.status = !beforeInScope.length && !ahead ? 'nothing-to-fix' : !ahead ? 'no-change' : failing ? 'failing-tests' : result.after.total === 0 ? 'fixed' : 'partial';

		const notes = await fs.readFile(path.join(ctx.workdir, 'notes', `${name}.md`), 'utf8').catch(() => '');
		const body = renderPrBody({ repository, before: beforeInScope, after: afterInScope, projects: state.projects, verification, severities: ctx.severities, otherFindings, notes });
		result.prBody = path.join(ctx.workdir, 'results', `${name}.md`);
		await fs.writeFile(result.prBody, body);

		if (ctx.push && ahead && (!failing || ctx.allowFailing)) {
			await git(['push', '--quiet', '-u', 'origin', ctx.branch]);
			const gh = (argv) => run('gh', argv, { cwd: dir, log });
			const open = JSON.parse((await gh(['pr', 'list', '--repo', repository, '--state', 'open', '--json', 'number,url,headRefName', '--limit', '100'])).output);
			const existing = open.find((pr) => pr.headRefName === ctx.branch);
			if (existing) {
				await gh(['pr', 'edit', String(existing.number), '--repo', repository, '--body-file', result.prBody]);
				Object.assign(result, { pr: existing.url, prAction: 'updated' });
			} else {
				const title = `fix(deps): resolve known dependency vulnerabilities${failing ? ' [tests failing]' : ''}`;
				const created = await gh(['pr', 'create', '--repo', repository, '--draft', '--base', defaultBranch, '--head', ctx.branch, '--title', title, '--body-file', result.prBody]);
				Object.assign(result, { pr: created.output.trim().split('\n').pop(), prAction: 'created' });
			}
			const others = open.filter((pr) => pr.headRefName !== ctx.branch && pr.headRefName.startsWith(BRANCH_PREFIX));
			if (others.length) result.warnings.push(`other open fix PRs: ${others.map((pr) => pr.url).join(', ')}`);
		} else if (ctx.push && ahead && failing) {
			result.warnings.push('not pushed – tests newly fail (fix them in the checkout and re-run, or pass --allow-failing)');
		}
		await fs.mkdir(path.dirname(stateFile), { recursive: true });
		await fs.writeFile(stateFile, JSON.stringify(state, null, 2));
	} catch (error) {
		result.error = error.message;
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
	return result;
}

const ICONS = { fixed: '✅', partial: '🟡', 'failing-tests': '❌', 'no-change': '➖', 'nothing-to-fix': '✨', error: '✖' };

function describe(result) {
	if (result.status === 'error') return `${ICONS.error} ${result.repository}: ${result.error}`;
	const counts = (c) => `${c.total} (${['Critical', 'High'].map((s) => `${c[s]} ${s.toLowerCase()}`).join(', ')})`;
	const lines = [`${ICONS[result.status]} ${result.repository}: ${result.status} – ${counts(result.before)} → ${counts(result.after)}${result.pr ? ` – PR ${result.prAction}: ${result.pr}` : ''}`];
	result.verification.forEach((entry) => lines.push(`   tests ${entry.dir || 'root'}: ${entry.result.status}${entry.result.newFailures ? ` (${entry.result.newFailures.length} new)` : ''}`));
	const { major, skipped, unfixable, otherEcosystems } = result.outstanding;
	if (major.length) lines.push(`   needs a major upgrade: ${major.map((entry) => `${entry.name}@${entry.version}→${entry.target}`).join(', ')}`);
	if (skipped.length) lines.push(`   not changed automatically: ${skipped.map((entry) => `${entry.name} (${entry.reason})`).join('; ')}`);
	if (unfixable.length) lines.push(`   no fix available: ${unfixable.map((entry) => `${entry.name}@${entry.version}`).join(', ')}`);
	if (otherEcosystems.length) lines.push(`   other ecosystems (manual): ${otherEcosystems.length} packages`);
	result.warnings.forEach((warning) => lines.push(`   ⚠️  ${warning}`));
	return lines.join('\n');
}

async function main() {
	if (args.help || !args.repos) {
		console.log(USAGE);
		process.exitCode = args.help ? 0 : 1;
		return;
	}
	if (!['test', 'install', 'none'].includes(args.verify)) throw new Error('--verify must be test, install or none');
	for (const [command, argv, hint] of [
		['gh', ['auth', 'status'], 'Log in with `gh auth login`.'],
		['npm', ['--version'], 'Install Node.js/npm.'],
		[args.grype, ['version'], 'Install grype with `brew install grype`.'],
	]) {
		await run(command, argv, {}).catch(() => {
			throw new Error(`${command} ${argv[0]} failed. ${hint}`);
		});
	}
	if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) process.env.GH_TOKEN = (await run('gh', ['auth', 'token'], {})).output.trim();

	const ctx = {
		workdir: path.resolve(args.workdir),
		branch: args.branch?.trim() || defaultBranchName(),
		severities: severitiesFrom(args.severity),
		verify: args.verify,
		testCommand: args['test-command'],
		push: args.push,
		allowFailing: args['allow-failing'],
		noAuditFix: args['no-audit-fix'],
		grype: args.grype,
	};
	const check = await run('git', ['check-ref-format', '--branch', ctx.branch], { allowFail: true });
	if (check.code !== 0) throw new Error(`"${ctx.branch}" isn't a valid branch name`);

	const repositories = await resolveRepositories(parseEntries(args.repos, args.owner), (owner) => listOwnerRepos(owner, { includeArchived: args['include-archived'] }));
	if (!repositories.length) throw new Error('No repositories matched.');
	await Promise.all(['logs', 'results', 'state'].map((sub) => fs.mkdir(path.join(ctx.workdir, sub), { recursive: true })));
	console.log(`Fixing ${ctx.severities.join('/').toLowerCase()} vulnerabilities in ${repositories.length} repositories on branch ${ctx.branch}${ctx.push ? ' (will push and open draft PRs)' : ' (dry run: commits stay local – add --push to open PRs)'}…`);
	await run(ctx.grype, ['db', 'update'], { env: { GRYPE_CHECK_FOR_APP_UPDATE: 'false' } });

	const queue = [...repositories];
	const results = [];
	const worker = async () => {
		while (queue.length) {
			const result = await processRepository(queue.shift(), ctx);
			results.push(result);
			console.log(describe(result));
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(Number.parseInt(args.concurrency, 10) || 1, repositories.length)) }, worker));

	const resultsFile = path.join(ctx.workdir, 'results.json');
	const previous = await readJson(resultsFile, []);
	const merged = [...previous.filter((entry) => !results.some((result) => result.repository === entry.repository)), ...results].sort((a, b) => a.repository.localeCompare(b.repository));
	await fs.writeFile(resultsFile, JSON.stringify(merged, null, 2));
	console.log(`\nWrote ${resultsFile} (checkouts, logs and PR descriptions are in ${ctx.workdir})`);
	if (results.some((result) => result.status === 'error')) process.exitCode = 1;
}

main().catch((error) => {
	console.error(`Error: ${error.message}`);
	process.exitCode = 1;
});
