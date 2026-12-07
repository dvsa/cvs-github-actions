import { promises as fs } from 'node:fs';
import path from 'node:path';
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
 * - packages[]: { type, name, versions: { [version]: [[repoIndex, ...pathIndexes]] } }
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

	const packages = new Map();
	const repos = sorted.map((scan, repoIndex) => {
		for (const pkg of scan.packages ?? []) {
			const key = `${pkg.type}\u0000${pkg.name}`;
			const entry = packages.get(key) ?? { type: pkg.type, name: pkg.name, versions: {} };
			(entry.versions[pkg.version] ??= []).push([repoIndex, ...pkg.paths.map(intern)]);
			packages.set(key, entry);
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
		};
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
