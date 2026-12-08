import path from 'node:path';

/**
 * Converts a syft-json document into compact { type, name, version, paths } records, with paths relative to
 * the scanned repository root(s).
 */
export function normaliseSyft(doc, roots) {
	const prefixes = roots.map((root) => root.replace(/\/+$/, '') + path.sep);
	const relative = (file) => {
		const prefix = prefixes.find((candidate) => file.startsWith(candidate));
		return prefix ? file.slice(prefix.length) : file.replace(/^\/+/, '');
	};

	const packages = new Map();
	for (const artifact of doc.artifacts ?? []) {
		const version = artifact.version || 'UNKNOWN';
		const key = `${artifact.type}\u0000${artifact.name}\u0000${version}`;
		const existing = packages.get(key) ?? { type: artifact.type, name: artifact.name, version, paths: [] };
		for (const location of artifact.locations ?? []) {
			const rel = relative(location.path);
			if (!existing.paths.includes(rel)) existing.paths.push(rel);
		}
		packages.set(key, existing);
	}
	return [...packages.values()].sort((a, b) => `${a.type}${a.name}${a.version}`.localeCompare(`${b.type}${b.name}${b.version}`));
}
