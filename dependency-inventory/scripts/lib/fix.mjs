/**
 * Planning and reporting for automated dependency fixes (scripts/fix.mjs). Everything here is pure so it can be unit
 * tested; the CLI does the cloning, npm and git work.
 */
import { SEVERITIES } from './grype.mjs';
import { compareVersionStrings, satisfies } from './version-range.mjs';

export const BRANCH_PREFIX = 'security/dependency-fixes';
export const MAIN_SEVERITIES = SEVERITIES.slice(0, 4);

export const defaultBranchName = (date = new Date()) => `${BRANCH_PREFIX}-${date.toISOString().slice(0, 10)}`;

/** "high" → ['Critical', 'High']. */
export function severitiesFrom(minimum) {
	const index = MAIN_SEVERITIES.findIndex((severity) => severity.toLowerCase() === String(minimum).toLowerCase());
	if (index < 0) throw new Error(`Unknown severity "${minimum}" – use one of ${MAIN_SEVERITIES.join(', ').toLowerCase()}`);
	return MAIN_SEVERITIES.slice(0, index + 1);
}

const normaliseSeverity = (value) => SEVERITIES.find((severity) => severity.toLowerCase() === String(value ?? '').toLowerCase()) ?? 'Unknown';

/** Grype JSON → one finding per location, package and advisory, with paths relative to the scanned directory. */
export function grypeFindings(doc, roots) {
	const relative = (file) => {
		for (const root of roots) if (file.startsWith(`${root}/`)) return file.slice(root.length + 1);
		return file.replace(/^\/+/, '');
	};
	const findings = new Map();
	for (const { artifact, vulnerability } of doc.matches ?? []) {
		if (!artifact || !vulnerability?.id) continue;
		for (const location of artifact.locations?.length ? artifact.locations : [{ path: '' }]) {
			const finding = {
				path: relative(location.path ?? ''),
				type: artifact.type,
				name: artifact.name,
				version: artifact.version,
				id: vulnerability.id,
				severity: normaliseSeverity(vulnerability.severity),
				fixState: vulnerability.fix?.state ?? 'unknown',
				fixVersions: vulnerability.fix?.versions ?? [],
			};
			findings.set([finding.path, finding.type, finding.name, finding.version, finding.id].join('\u0000'), finding);
		}
	}
	return [...findings.values()];
}

/** Severity counts for findings, counting each advisory once per manifest and package. */
export function countFindings(findings) {
	const counts = Object.fromEntries(MAIN_SEVERITIES.map((severity) => [severity, 0]));
	const seen = new Set();
	for (const finding of findings) {
		const key = `${finding.path}\u0000${finding.name}\u0000${finding.id}`;
		if (seen.has(key) || !(finding.severity in counts)) continue;
		seen.add(key);
		counts[finding.severity]++;
	}
	return { ...counts, total: seen.size };
}

/** Advisories present before but not after, matched by manifest, package and advisory (the version will have moved). */
export function resolvedFindings(before, after) {
	const remaining = new Set(after.map((finding) => `${finding.path}\u0000${finding.name}\u0000${finding.id}`));
	const seen = new Set();
	return before.filter((finding) => {
		const key = `${finding.path}\u0000${finding.name}\u0000${finding.id}`;
		if (remaining.has(key) || seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

const isNewer = (candidate, version) => compareVersionStrings(candidate, version) > 0;
const compatible = (version, candidate) => satisfies(candidate, `^${version}`);

/**
 * Picks one version that fixes every advisory for an installed version: the lowest semver-compatible fix for each
 * advisory, then the highest of those. `major` is true when any advisory has no compatible fix.
 */
export function chooseTarget(version, fixVersionLists) {
	let target = null;
	let major = false;
	for (const versions of fixVersionLists) {
		const candidates = versions.filter((candidate) => isNewer(candidate, version)).sort(compareVersionStrings);
		if (!candidates.length) return null;
		const pick = candidates.find((candidate) => compatible(version, candidate)) ?? candidates[0];
		if (!compatible(version, pick)) major = true;
		if (!target || compareVersionStrings(pick, target) > 0) target = pick;
	}
	return target ? { target, major } : null;
}

const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const PLAIN_RANGE = /^[~^]?\d+(\.\d+){0,2}([-+][\w.-]+)?$/;

const overrideName = (key) => (key.startsWith('@') ? `@${key.slice(1).split('@')[0]}` : key.split('@')[0]);

/**
 * Works out the package.json changes for one npm project from grype findings (after `npm audit fix` has run):
 * - direct dependencies are bumped in place (keeping the ^/~/exact style),
 * - transitive ones get a version-scoped override (`"qs@6.15.2": "^6.16.1"`), so other major lines are untouched,
 * - an existing plain override for the package is raised instead of adding a second one.
 * Anything needing a major upgrade, without a fix, or that can't be changed safely is returned for a human/agent.
 */
export function planNpmProject({ lockfile, findings, manifest, lock, severities }) {
	const plan = { bumps: [], overrides: [], major: [], unfixable: [], skipped: [] };
	const groups = new Map();
	for (const finding of findings) {
		if (finding.type !== 'npm' || finding.path !== lockfile || !severities.includes(finding.severity)) continue;
		const key = `${finding.name}@${finding.version}`;
		const group = groups.get(key) ?? { name: finding.name, version: finding.version, advisories: [] };
		if (!group.advisories.some((advisory) => advisory.id === finding.id)) group.advisories.push(finding);
		groups.set(key, group);
	}

	const existingOverrides = manifest.overrides ?? {};
	for (const { name, version, advisories } of groups.values()) {
		const ids = advisories.map((advisory) => advisory.id);
		const fixable = advisories.filter((advisory) => advisory.fixState === 'fixed' && advisory.fixVersions.length);
		const unfixable = advisories.filter((advisory) => !fixable.includes(advisory));
		if (unfixable.length) plan.unfixable.push({ name, version, ids: unfixable.map((advisory) => advisory.id) });
		if (!fixable.length) continue;
		const choice = chooseTarget(
			version,
			fixable.map((advisory) => advisory.fixVersions),
		);
		const entry = { name, version, target: choice?.target ?? null, ids: fixable.map((advisory) => advisory.id) };
		if (!choice) {
			plan.unfixable.push(entry);
			continue;
		}
		if (choice.major) {
			plan.major.push(entry);
			continue;
		}

		const section = DEPENDENCY_SECTIONS.find((candidate) => manifest[candidate]?.[name]);
		if (section) {
			const spec = manifest[section][name];
			if (lock?.packages?.[`node_modules/${name}`]?.version !== version) {
				plan.skipped.push({ ...entry, reason: `a nested copy of direct dependency ${name} (${spec})` });
			} else if (!PLAIN_RANGE.test(spec)) {
				plan.skipped.push({ ...entry, reason: `direct dependency spec "${spec}" isn't a plain version range` });
			} else {
				plan.bumps.push({ ...entry, section, from: spec, to: `${spec.match(/^[~^]/)?.[0] ?? ''}${choice.target}` });
			}
			continue;
		}

		const existing = Object.keys(existingOverrides).filter((key) => overrideName(key) === name);
		if (existing.length === 0) {
			plan.overrides.push({ ...entry, key: `${name}@${version}`, from: null, to: `^${choice.target}` });
		} else if (existing.length === 1 && existing[0] === name && typeof existingOverrides[name] === 'string' && PLAIN_RANGE.test(existingOverrides[name])) {
			const from = existingOverrides[name];
			plan.overrides.push({ ...entry, key: name, from, to: `${from.match(/^[~^]/)?.[0] ?? ''}${choice.target}` });
		} else {
			plan.skipped.push({ ...entry, reason: `existing override ${existing.map((key) => `"${key}"`).join(', ')}` });
		}
	}
	// Several vulnerable versions of one package can share an existing override; keep the highest target.
	const byKey = new Map();
	for (const override of plan.overrides) {
		const current = byKey.get(override.key);
		if (!current || compareVersionStrings(override.target, current.target) > 0) byKey.set(override.key, { ...override, ids: [...new Set([...(current?.ids ?? []), ...override.ids])] });
	}
	plan.overrides = [...byKey.values()];
	return plan;
}

export const planHasChanges = (plan) => plan.bumps.length > 0 || plan.overrides.length > 0;

/** Applies a plan to package.json text, keeping its indentation and trailing newline. */
export function updateManifest(text, plan) {
	const indent = text.match(/^([ \t]+)"/m)?.[1] ?? '  ';
	const manifest = JSON.parse(text);
	for (const bump of plan.bumps) manifest[bump.section][bump.name] = bump.to;
	for (const override of plan.overrides) (manifest.overrides ??= {})[override.key] = override.to;
	return `${JSON.stringify(manifest, null, indent)}${text.endsWith('\n') ? '\n' : ''}`;
}

const ANSI = /\u001b\[[0-9;]*m/g;
const FAILURE_LINE = /^(FAIL\s|●\s|✕|✗|×|not ok\b|\d+\)\s|failing:?\s)/;

/** Lines that identify failing tests (jest, vitest, mocha, node:test, tap), without timings. */
export function failureSignature(output) {
	return [
		...new Set(
			String(output)
				.replace(ANSI, '')
				.split('\n')
				.map((line) => line.trim())
				.filter((line) => FAILURE_LINE.test(line))
				.map((line) => line.replace(/\s*\(\d+(\.\d+)?\s*m?s\)$/, '')),
		),
	];
}

/**
 * Compares test runs before and after the fix. Tests that already failed on the default branch (e.g. integration tests
 * needing a database) don't count against the fix; new failures do.
 */
export function compareVerification(before, after) {
	if (!after) return { status: 'not-run' };
	if (after.ok) return { status: 'passed' };
	if (!before) return { status: 'failed', detail: 'tests fail and there is no baseline to compare with' };
	if (before.ok) return { status: 'regressed', newFailures: after.signature };
	const known = new Set(before.signature);
	const newFailures = after.signature.filter((line) => !known.has(line));
	if (after.signature.length && newFailures.length === 0) return { status: 'pre-existing', count: after.signature.length };
	return newFailures.length ? { status: 'regressed', newFailures } : { status: 'failed', detail: 'tests fail before and after, and the failures could not be compared' };
}

export const VERIFICATION_OK = new Set(['passed', 'pre-existing', 'not-run']);

const escapeCell = (value) => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
const sevOrder = (a, b) => MAIN_SEVERITIES.indexOf(a.severity) - MAIN_SEVERITIES.indexOf(b.severity) || a.name.localeCompare(b.name);
const VERIFY_LABELS = {
	passed: '✅ Tests pass',
	'pre-existing': '⚠️ Tests have the same failures as the default branch (none new)',
	regressed: '❌ New test failures',
	failed: '❌ Tests fail',
	'not-run': '➖ Tests not run',
};

/** Pull request description for one repository's fix. */
export function renderPrBody({ repository, before, after, projects, verification, severities, otherFindings = [], notes = '', generator = 'dependency-inventory/scripts/fix.mjs' }) {
	const beforeCounts = countFindings(before);
	const afterCounts = countFindings(after);
	const resolved = resolvedFindings(before, after).sort(sevOrder);
	const lines = [
		'## 🔒 Dependency vulnerability fixes',
		'',
		`Automated fixes for known vulnerabilities (${severities.join(', ').toLowerCase()}) found by [grype](https://github.com/anchore/grype) in \`${repository}\`. Generated by \`${generator}\` – review before merging.`,
		'',
		`| | ${MAIN_SEVERITIES.join(' | ')} | Total |`,
		`| --- | ${MAIN_SEVERITIES.map(() => '---').join(' | ')} | --- |`,
		`| Before | ${MAIN_SEVERITIES.map((severity) => beforeCounts[severity]).join(' | ')} | ${beforeCounts.total} |`,
		`| After | ${MAIN_SEVERITIES.map((severity) => afterCounts[severity]).join(' | ')} | ${afterCounts.total} |`,
		'',
		'### What changed',
		'',
	];
	for (const project of projects) {
		const where = project.dir || 'root';
		const changes = [];
		if (project.auditFix) changes.push('`npm audit fix` (semver-compatible lockfile updates)');
		project.plan.bumps.forEach((bump) => changes.push(`bumped \`${bump.name}\` \`${bump.from}\` → \`${bump.to}\` (${bump.ids.join(', ')})`));
		project.plan.overrides.forEach((override) =>
			changes.push(`override \`"${override.key}": "${override.to}"\`${override.from ? ` (was \`${override.from}\`)` : ''} – transitive, ${override.ids.join(', ')}`),
		);
		if (changes.length) lines.push(`- **${escapeCell(where)}**`, ...changes.map((change) => `  - ${change}`));
	}
	if (resolved.length) {
		lines.push('', `<details><summary>Resolved advisories (${resolved.length})</summary>`, '', '| Severity | Advisory | Package | Manifest |', '| --- | --- | --- | --- |');
		resolved.forEach((finding) => lines.push(`| ${finding.severity} | ${finding.id} | ${escapeCell(`${finding.name}@${finding.version}`)} | \`${escapeCell(finding.path)}\` |`));
		lines.push('', '</details>');
	}

	const open = [];
	for (const project of projects) {
		const where = project.dir ? ` (${project.dir})` : '';
		project.plan.major.forEach((entry) => open.push(`- **Needs a major upgrade**: \`${entry.name}@${entry.version}\` → \`${entry.target}\`${where} – ${entry.ids.join(', ')}`));
		project.plan.skipped.forEach((entry) => open.push(`- **Not changed automatically**: \`${entry.name}@${entry.version}\` → \`${entry.target}\`${where} – ${entry.reason}`));
		project.plan.unfixable.forEach((entry) => open.push(`- **No fix available yet**: \`${entry.name}@${entry.version}\`${where} – ${entry.ids.join(', ')}`));
	}
	const others = new Map();
	otherFindings.forEach((finding) => others.set(`${finding.type} ${finding.name}@${finding.version} (${finding.path})`, [...new Set([...(others.get(`${finding.type} ${finding.name}@${finding.version} (${finding.path})`) ?? []), finding.id])]));
	others.forEach((ids, label) => open.push(`- **Not npm – fix manually**: ${escapeCell(label)} – ${ids.join(', ')}`));
	if (open.length) lines.push('', '### Still open', '', ...open);

	lines.push('', '### Verification', '');
	for (const project of verification) {
		const result = project.result;
		const detail =
			result.status === 'pre-existing'
				? ` (${result.count} failing)`
				: result.status === 'regressed'
					? `:\n${result.newFailures
							.slice(0, 10)
							.map((line) => `  - \`${escapeCell(line)}\``)
							.join('\n')}`
					: result.detail
						? ` – ${result.detail}`
						: '';
		lines.push(`- **${escapeCell(project.dir || 'root')}**: ${VERIFY_LABELS[result.status] ?? result.status}${detail} (\`npm ci\` + \`${escapeCell(project.command)}\`)`);
	}
	if (!verification.length) lines.push('- Not verified locally – rely on this PR’s checks.');
	if (notes.trim()) lines.push('', '### Notes', '', notes.trim());
	lines.push('', '> Overrides pin transitive packages to fixed versions; once the parent package ships a fix, the override can be removed.');
	return `${lines.join('\n')}\n`;
}

/** Conventional-commit message for the fix commit. */
export function commitMessage(before, after, projects) {
	const resolved = resolvedFindings(before, after);
	const counts = countFindings(resolved);
	const headline = MAIN_SEVERITIES.filter((severity) => counts[severity])
		.slice(0, 2)
		.map((severity) => `${counts[severity]} ${severity.toLowerCase()}`)
		.join(', ');
	const subject = resolved.length ? `fix(deps): resolve ${resolved.length} known ${resolved.length === 1 ? 'vulnerability' : 'vulnerabilities'}${headline ? ` (${headline})` : ''}` : 'fix(deps): update vulnerable dependencies';
	const body = projects.flatMap((project) => [
		...(project.auditFix ? [`- ${project.dir || 'root'}: npm audit fix`] : []),
		...project.plan.bumps.map((bump) => `- ${project.dir || 'root'}: ${bump.name} ${bump.from} -> ${bump.to}`),
		...project.plan.overrides.map((override) => `- ${project.dir || 'root'}: override ${override.key} -> ${override.to}`),
	]);
	return body.length ? `${subject}\n\n${body.join('\n')}` : subject;
}
