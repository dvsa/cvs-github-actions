import { promises as fs } from 'node:fs';
import path from 'node:path';
import { dependencyKey } from './dependabot.mjs';
import { SEVERITIES } from './grype.mjs';
import { compareVersionStrings } from './version-range.mjs';

export const SCHEMA_VERSION = 1;

/** Reads every per-repository scan result (*.json) below dir. */
export async function readScans(dir) {
	const scans = [];
	for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
		scans.push(JSON.parse(await fs.readFile(path.join(entry.parentPath ?? entry.path, entry.name), 'utf8')));
	}
	return scans;
}

/**
 * Merges per-repository scan results into a single inventory document.
 *
 * Shape (schemaVersion 1):
 * - repos[]: repository metadata, runtimes/technologies and scan errors
 * - paths[]: interned file paths, referenced by index from packages
 * - packages[]: { type, name, versions: { [version]: [[repoIndex, ...pathIndexes]] },
 *                 advisories?: { [version]: [[advisoryIndex, fixState, ...fixVersions]] },
 *                 relationships?: { [version]: [[repoIndex, pathIndex, relationship, scope, ...dependabotAlertNumbers]] } }
 *   relationships come from Dependabot alerts: relationship is direct|transitive|unknown|inconclusive, scope is
 *   runtime|development|null. Only packages with an open alert in that repository/manifest have one.
 * - advisories[]: vulnerability details (id, aliases, severity, cvss, epss, kev, description, urls, ...)
 * - repos[].vulnerabilities: { scanned, error, counts: { Critical, High, ..., kev, fixable, total } }
 * - repos[].dependabot?: { status: enabled|disabled|no-access|unavailable|error, scanned, error, alerts } – present when
 *   Dependabot alerts were requested
 */
export function buildInventory(scans, source = {}) {
	const sorted = [...scans].sort((a, b) => a.repository.localeCompare(b.repository));
	const paths = [];
	const pathIndex = new Map();
	const intern = (value) => {
		if (!pathIndex.has(value)) {
			pathIndex.set(value, paths.length);
			paths.push(value);
		}
		return pathIndex.get(value);
	};

	const advisories = [];
	const advisoryIndex = new Map();
	const internAdvisory = (advisory) => {
		if (!advisoryIndex.has(advisory.id)) {
			advisoryIndex.set(advisory.id, advisories.length);
			advisories.push(advisory);
		}
		return advisoryIndex.get(advisory.id);
	};

	const packages = new Map();
	const seenMatches = new Set();
	const repos = sorted.map((scan, repoIndex) => {
		const dependabot = new Map((scan.dependabot ?? []).map((dependency) => [dependencyKey(dependency.path, dependency.name), dependency]));
		for (const pkg of scan.packages ?? []) {
			const key = `${pkg.type}\u0000${pkg.name}`;
			const entry = packages.get(key) ?? { type: pkg.type, name: pkg.name, versions: {} };
			(entry.versions[pkg.version] ??= []).push([repoIndex, ...pkg.paths.map(intern)]);
			packages.set(key, entry);
			for (const file of pkg.paths) {
				const dependency = dependabot.get(dependencyKey(file, pkg.name));
				if (!dependency) continue;
				((entry.relationships ??= {})[pkg.version] ??= []).push([repoIndex, intern(file), dependency.relationship, dependency.scope, ...dependency.alerts]);
			}
		}

		for (const match of scan.matches ?? []) {
			const details = scan.advisories?.[match.id];
			const entry = packages.get(`${match.type}\u0000${match.name}`);
			if (!details || !entry?.versions[match.version]) continue;
			const index = internAdvisory(details);
			const matchKey = `${match.type}\u0000${match.name}\u0000${match.version}\u0000${match.id}`;
			if (!seenMatches.has(matchKey)) {
				seenMatches.add(matchKey);
				((entry.advisories ??= {})[match.version] ??= []).push([index, match.fixState, ...match.fixVersions]);
			}
		}

		return {
			name: scan.repository,
			url: scan.url ?? null,
			defaultBranch: scan.defaultBranch ?? null,
			commit: scan.commit ?? null,
			pushedAt: scan.pushedAt ?? null,
			archived: scan.archived ?? false,
			visibility: scan.visibility ?? null,
			languages: scan.languages ?? [],
			runtimes: scan.runtimes ?? [],
			packageCount: scan.packages?.length ?? 0,
			error: scan.error ?? null,
			scannedAt: scan.scannedAt ?? null,
			vulnerabilities: {
				scanned: Array.isArray(scan.matches),
				error: scan.vulnerabilityError ?? null,
				counts: Object.fromEntries([...SEVERITIES, 'kev', 'fixable', 'total'].map((key) => [key, 0])),
			},
			...(scan.dependabot || scan.dependabotError
				? {
						dependabot: {
							status: Array.isArray(scan.dependabot) ? 'enabled' : (scan.dependabotStatus ?? (/disabled/i.test(scan.dependabotError ?? '') ? 'disabled' : 'error')),
							scanned: Array.isArray(scan.dependabot),
							error: scan.dependabotError ?? null,
							alerts: (scan.dependabot ?? []).reduce((total, dependency) => total + dependency.alerts.length, 0),
						},
					}
				: {}),
		};
	});

	// Advisories belong to a package version, so every scanned repository using that version is affected.
	const repoAdvisories = repos.map(() => new Map());
	for (const entry of packages.values()) {
		for (const [version, list] of Object.entries(entry.advisories ?? {})) {
			for (const [repoIndex] of entry.versions[version]) {
				if (!repos[repoIndex].vulnerabilities.scanned) continue;
				for (const [index, , ...fixVersions] of list) {
					repoAdvisories[repoIndex].set(index, (repoAdvisories[repoIndex].get(index) ?? false) || fixVersions.length > 0);
				}
			}
		}
	}
	repoAdvisories.forEach((found, repoIndex) => {
		const counts = repos[repoIndex].vulnerabilities.counts;
		for (const [index, fixable] of found) {
			counts[advisories[index].severity] += 1;
			counts.total += 1;
			if (advisories[index].kev) counts.kev += 1;
			if (fixable) counts.fixable += 1;
		}
	});

	const packageList = [...packages.values()]
		.map((entry) => ({
			...entry,
			versions: Object.fromEntries(Object.entries(entry.versions).sort(([a], [b]) => compareVersionStrings(b, a))),
		}))
		.sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type));

	return {
		schemaVersion: SCHEMA_VERSION,
		generatedAt: source.generatedAt ?? new Date().toISOString(),
		source,
		repos,
		paths,
		packages: packageList,
		advisories,
		vulnerabilityDb: sorted.map((scan) => scan.vulnerabilityDb).filter(Boolean).sort()[0] ?? null,
	};
}

const escapeCell = (value) => String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Groups runtime/technology findings across repositories: [{ type, name, version, repos: [{ name, url, paths }] }]. */
export function groupRuntimes(inventory, types = null) {
	const groups = new Map();
	for (const repo of inventory.repos) {
		for (const runtime of repo.runtimes) {
			if (types && !types.includes(runtime.type)) continue;
			const key = `${runtime.type}\u0000${runtime.name}\u0000${runtime.version}`;
			const group = groups.get(key) ?? { type: runtime.type, name: runtime.name, version: runtime.version, repos: [] };
			group.repos.push({ name: repo.name, url: repo.url, paths: runtime.paths });
			groups.set(key, group);
		}
	}
	return [...groups.values()].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name) || compareVersionStrings(a.version, b.version));
}

/**
 * Lists each advisory with the package versions it affects, sorted by priority (known exploited, severity, risk):
 * [{ advisory, affected: [{ type, name, version, fixState, fixVersions, repos: Set<repoIndex> }], repos: Set<repoIndex> }]
 */
export function indexAdvisories(inventory) {
	const entries = (inventory.advisories ?? []).map((advisory) => ({ advisory, affected: [], repos: new Set() }));
	for (const pkg of inventory.packages) {
		for (const [version, list] of Object.entries(pkg.advisories ?? {})) {
			const repos = new Set(pkg.versions[version].map(([repo]) => repo).filter((repo) => inventory.repos[repo].vulnerabilities?.scanned));
			for (const [index, fixState, ...fixVersions] of list) {
				entries[index].affected.push({ type: pkg.type, name: pkg.name, version, fixState, fixVersions, repos });
				repos.forEach((repo) => entries[index].repos.add(repo));
			}
		}
	}
	return entries.sort(compareAdvisories);
}

export function compareAdvisories(a, b) {
	return (
		Number(Boolean(b.advisory.kev)) - Number(Boolean(a.advisory.kev)) ||
		SEVERITIES.indexOf(a.advisory.severity) - SEVERITIES.indexOf(b.advisory.severity) ||
		(b.advisory.risk ?? 0) - (a.advisory.risk ?? 0) ||
		b.repos.size - a.repos.size ||
		a.advisory.id.localeCompare(b.advisory.id)
	);
}

export function renderSummary(inventory, { maxRows = 40 } = {}) {
	const failed = inventory.repos.filter((repo) => repo.error);
	const occurrences = inventory.packages.reduce((total, pkg) => total + Object.keys(pkg.versions).length, 0);
	const lines = [
		'## 📦 Dependency inventory',
		'',
		`| Repositories | Scanned | Failed | Packages | Package versions |`,
		`| --- | --- | --- | --- | --- |`,
		`| ${inventory.repos.length} | ${inventory.repos.length - failed.length} | ${failed.length} | ${inventory.packages.length} | ${occurrences} |`,
		'',
	];

	if (inventory.advisories?.length) {
		const totals = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
		inventory.advisories.forEach((advisory) => (totals[advisory.severity] += 1));
		const kev = indexAdvisories(inventory).filter((entry) => entry.advisory.kev);
		lines.push(
			'### 🛡️ Vulnerabilities',
			'',
			`| Critical | High | Medium | Low | Known exploited |`,
			`| --- | --- | --- | --- | --- |`,
			`| ${totals.Critical} | ${totals.High} | ${totals.Medium} | ${totals.Low} | ${kev.length} |`,
			'',
		);
		if (kev.length > 0) {
			lines.push('#### 🚨 Known exploited (CISA KEV)', '', '| Advisory | Package | Fix | Repositories |', '| --- | --- | --- | --- |');
			for (const { advisory, affected, repos } of kev) {
				const packages = [...new Set(affected.map((entry) => `${entry.name}@${entry.version}`))].join(', ');
				const fixes = [...new Set(affected.flatMap((entry) => entry.fixVersions))].join(', ') || 'none';
				const names = [...repos].map((repo) => inventory.repos[repo].name).join(', ');
				lines.push(`| ${escapeCell([advisory.id, ...advisory.aliases].join(' / '))} | ${escapeCell(packages)} | ${escapeCell(fixes)} | ${escapeCell(names)} |`);
			}
			lines.push('');
		}
		const exposed = inventory.repos.filter((repo) => repo.vulnerabilities?.counts.total).sort((a, b) => b.vulnerabilities.counts.Critical - a.vulnerabilities.counts.Critical || b.vulnerabilities.counts.High - a.vulnerabilities.counts.High);
		if (exposed.length > 0) {
			lines.push('| Repository | Critical | High | Medium | Low | Fixable |', '| --- | --- | --- | --- | --- | --- |');
			for (const repo of exposed.slice(0, maxRows)) {
				const counts = repo.vulnerabilities.counts;
				lines.push(`| ${escapeCell(repo.name)} | ${counts.Critical} | ${counts.High} | ${counts.Medium} | ${counts.Low} | ${counts.fixable}/${counts.total} |`);
			}
			lines.push('');
		}
	}

	const disabled = inventory.repos.filter((repo) => repo.dependabot?.status === 'disabled');
	const unchecked = inventory.repos.filter((repo) => repo.dependabot && !['enabled', 'disabled'].includes(repo.dependabot.status));
	if (disabled.length > 0) {
		lines.push(
			'### ⚠️ Dependabot alerts disabled',
			'',
			`GitHub won't raise alerts for vulnerable dependencies in ${disabled.length} of ${inventory.repos.length} repositories – enable them under Settings → Code security: ${escapeCell(disabled.map((repo) => repo.name).join(', '))}`,
			'',
		);
	}
	if (unchecked.length > 0) {
		const reasons = new Map();
		unchecked.forEach((repo) => {
			const reason = (repo.dependabot.error ?? 'unknown error').replace(/ for this repository$/, '');
			reasons.set(reason, [...(reasons.get(reason) ?? []), repo.name]);
		});
		lines.push(`> ℹ️ Couldn't check Dependabot alerts for ${unchecked.length} ${unchecked.length === 1 ? 'repository' : 'repositories'} – ${escapeCell([...reasons].map(([reason, names]) => `${reason}: ${names.join(', ')}`).join('; '))}`, '');
	}

	const rows = groupRuntimes(inventory, ['runtime', 'lambda']);
	if (rows.length > 0) {
		lines.push('### Runtimes', '', '| Runtime | Version | Repositories |', '| --- | --- | --- |');
		for (const row of rows.slice(0, maxRows)) {
			lines.push(`| ${escapeCell(row.name)} | \`${escapeCell(row.version)}\` | ${row.repos.length} |`);
		}
		if (rows.length > maxRows) lines.push('', `_…and ${rows.length - maxRows} more (see the inventory artifact)._`);
		lines.push('');
	}

	if (failed.length > 0) {
		lines.push('### ⚠️ Failed scans', '', '| Repository | Error |', '| --- | --- |');
		for (const repo of failed) lines.push(`| ${escapeCell(repo.name)} | ${escapeCell(repo.error)} |`);
		lines.push('');
	}
	return lines.join('\n');
}
