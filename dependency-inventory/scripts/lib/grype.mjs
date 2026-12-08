export const SEVERITIES = ['Critical', 'High', 'Medium', 'Low', 'Negligible', 'Unknown'];

const MAX_DESCRIPTION = 2000;
const MAX_URLS = 8;

const normaliseSeverity = (value) => SEVERITIES.find((severity) => severity.toLowerCase() === String(value ?? '').toLowerCase()) ?? 'Unknown';
const round = (value, places) => (typeof value === 'number' ? Number(value.toFixed(places)) : null);

function advisory(match) {
	const vuln = match.vulnerability;
	const related = match.relatedVulnerabilities ?? [];
	const all = [vuln, ...related];
	const scores = all.flatMap((entry) => (entry.cvss ?? []).map((cvss) => cvss.metrics?.baseScore)).filter((score) => typeof score === 'number');
	const epss = all.flatMap((entry) => entry.epss ?? []).sort((a, b) => b.epss - a.epss)[0];
	const kev = vuln.knownExploited?.[0];
	const descriptions = all.map((entry) => entry.description).filter(Boolean);
	const longest = descriptions.reduce((best, text) => (text.length > best.length ? text : best), '');
	return {
		id: vuln.id,
		aliases: [...new Set(related.map((entry) => entry.id).filter((id) => id !== vuln.id))],
		severity: normaliseSeverity(vuln.severity),
		title: descriptions[0] && descriptions[0] !== longest ? descriptions[0] : null,
		description: longest.length > MAX_DESCRIPTION ? `${longest.slice(0, MAX_DESCRIPTION)}…` : longest || null,
		cvss: scores.length ? Math.max(...scores) : null,
		epss: round(epss?.epss, 5),
		epssPercentile: round(epss?.percentile, 4),
		risk: round(vuln.risk, 2),
		kev: kev
			? {
					dateAdded: kev.dateAdded ?? null,
					dueDate: kev.dueDate ?? null,
					ransomware: kev.knownRansomwareCampaignUse ?? null,
					requiredAction: kev.requiredAction ?? null,
				}
			: null,
		cwes: [...new Set(all.flatMap((entry) => (entry.cwes ?? []).map((cwe) => cwe.cwe ?? cwe)).filter((cwe) => typeof cwe === 'string'))],
		urls: [...new Set([vuln.dataSource, ...(vuln.urls ?? [])].filter(Boolean))].slice(0, MAX_URLS),
	};
}

/**
 * Converts a grype JSON report into { db, advisories: { [id]: advisory }, matches: [{ type, name, version, id, fixState, fixVersions }] }.
 * Matches are keyed by package type/name/version so they line up with the normalised syft packages.
 */
export function normaliseGrype(doc) {
	const advisories = {};
	const matches = new Map();
	for (const match of doc.matches ?? []) {
		const { artifact, vulnerability } = match;
		if (!artifact || !vulnerability?.id) continue;
		advisories[vulnerability.id] ??= advisory(match);
		const version = artifact.version || 'UNKNOWN';
		const key = `${artifact.type}\u0000${artifact.name}\u0000${version}\u0000${vulnerability.id}`;
		if (matches.has(key)) continue;
		matches.set(key, {
			type: artifact.type,
			name: artifact.name,
			version,
			id: vulnerability.id,
			fixState: vulnerability.fix?.state ?? 'unknown',
			fixVersions: vulnerability.fix?.versions ?? [],
		});
	}
	return {
		db: doc.descriptor?.db?.status?.built ?? doc.descriptor?.db?.built ?? null,
		advisories,
		matches: [...matches.values()],
	};
}
