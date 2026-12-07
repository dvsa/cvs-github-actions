import { paginate } from './github.mjs';

const RELATIONSHIP_RANK = { direct: 0, transitive: 1 };
const SCOPE_RANK = { runtime: 0, development: 1 };

/**
 * Key used to match a Dependabot alert to a syft package in the same manifest. Ecosystems name packages slightly
 * differently (Maven uses `group:artifact` where syft uses the artifact, Python ignores case and -/_/.), so the key is
 * the lower-cased last `:` segment with Python-style separators folded.
 */
export function dependencyKey(manifestPath, name) {
	return `${manifestPath}\u0000${String(name).toLowerCase().split(':').pop().replace(/[-_.]+/g, '-')}`;
}

/**
 * Converts Dependabot alerts into one record per manifest + package:
 * { path, name, ecosystem, relationship: direct|transitive|unknown|inconclusive, scope: runtime|development|null, alerts: [number] }
 */
export function normaliseDependabot(alerts) {
	const byKey = new Map();
	for (const alert of alerts ?? []) {
		const dependency = alert.dependency ?? {};
		const name = dependency.package?.name;
		const manifestPath = dependency.manifest_path;
		if (!name || !manifestPath) continue;
		const key = dependencyKey(manifestPath, name);
		const record = byKey.get(key) ?? { path: manifestPath, name, ecosystem: dependency.package.ecosystem ?? null, relationship: null, scope: null, alerts: [] };
		const relationship = dependency.relationship ?? 'unknown';
		if (record.relationship === null || (RELATIONSHIP_RANK[relationship] ?? 9) < (RELATIONSHIP_RANK[record.relationship] ?? 9)) record.relationship = relationship;
		const scope = dependency.scope ?? null;
		if (scope && (record.scope === null || SCOPE_RANK[scope] < (SCOPE_RANK[record.scope] ?? 9))) record.scope = scope;
		if (alert.number != null && !record.alerts.includes(alert.number)) record.alerts.push(alert.number);
		byKey.set(key, record);
	}
	return [...byKey.values()]
		.map((record) => ({ ...record, alerts: record.alerts.sort((a, b) => a - b) }))
		.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
}

/**
 * Fetches open Dependabot alerts for a repository. Throws with a readable message and `code` (disabled, no-access,
 * unavailable) when alerts are off or can't be read.
 */
export async function fetchDependabotAlerts(repository) {
	try {
		return await paginate(`/repos/${repository}/dependabot/alerts?state=open&per_page=100`);
	} catch (error) {
		if (error.status === 403 && /disabled/i.test(error.apiMessage ?? '')) {
			error.code = 'disabled';
			error.message = 'Dependabot alerts are disabled for this repository';
		} else if (error.status === 403) {
			error.code = 'no-access';
			error.message = 'The token lacks the "Dependabot alerts: read" permission';
		} else if (error.status === 404) {
			error.code = 'unavailable';
			error.message = 'Dependabot alerts are not available for this repository';
		}
		throw error;
	}
}
