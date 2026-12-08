/**
 * Loose version parsing/matching for an inventory that mixes npm, Docker, Lambda, Terraform and runtime versions.
 * Browser-safe and dependency-free: it is also bundled into the Docusaurus page.
 *
 * Supported range syntax: exact/prefix ("4.17.21", "4.17", "4.x"), comparators ("<4.17.21", ">=1.2 <2"),
 * caret/tilde ("^1.2.3", "~1.2.3", "~> 1.2"), hyphen ranges ("1.2 - 1.4") and alternatives joined by "||".
 * Ranges without digits fall back to a case-insensitive substring match (e.g. "alpine").
 */

export function parseVersion(input) {
	const text = String(input ?? '');
	if (/^sha\d+:/.test(text)) return null;
	const match = text.match(/(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?/);
	if (!match) return null;
	const parts = match[1].split('.').map(Number);
	// Only full semver versions carry pre-release tags; "20-alpine" is a variant, not a pre-release.
	return { parts, pre: parts.length >= 3 ? (match[2] ?? null) : null };
}

export function compareVersions(a, b) {
	const length = Math.max(a.parts.length, b.parts.length);
	for (let i = 0; i < length; i++) {
		const diff = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
		if (diff !== 0) return Math.sign(diff);
	}
	if (a.pre === b.pre) return 0;
	if (a.pre === null) return 1;
	if (b.pre === null) return -1;
	return Math.sign(a.pre.localeCompare(b.pre, undefined, { numeric: true }));
}

function parseSpec(text) {
	const parts = [];
	for (const segment of text.split('.')) {
		if (/^[xX*]$/.test(segment) || segment === '') break;
		const number = segment.match(/^\d+/);
		if (!number) break;
		parts.push(Number(number[0]));
		if (number[0] !== segment) break;
	}
	const pre = text.match(/^\d+(?:\.\d+)*-([0-9A-Za-z.-]+)/)?.[1] ?? null;
	return { parts, pre };
}

function bump(parts, index) {
	const next = parts.slice(0, index + 1);
	next[index] = (next[index] ?? 0) + 1;
	return { parts: next, pre: '0' };
}

function comparatorToTests(token) {
	const match = token.match(/^(<=|>=|<|>|=|\^|~>|~)?v?(.*)$/);
	const [, op = '', rest] = match;
	const spec = parseSpec(rest);
	if (spec.parts.length === 0) return [() => true];

	const atLeast = (v) => compareVersions(v, spec) >= 0;
	// Partial versions cover the whole range they name (npm semantics): "<=1.4" means "<1.5.0", ">1.4" means ">=1.5.0".
	const partial = spec.parts.length < 3;
	const nextAfter = partial ? bump(spec.parts, spec.parts.length - 1) : null;
	switch (op) {
		case '<':
			return [(v) => compareVersions(v, spec) < 0];
		case '<=':
			return [partial ? (v) => compareVersions(v, nextAfter) < 0 : (v) => compareVersions(v, spec) <= 0];
		case '>':
			return [partial ? (v) => compareVersions(v, nextAfter) >= 0 : (v) => compareVersions(v, spec) > 0];
		case '>=':
			return [atLeast];
		case '^': {
			const index = Math.max(0, spec.parts.findIndex((part) => part !== 0));
			const upper = bump(spec.parts, Math.min(index, spec.parts.length - 1));
			return [atLeast, (v) => compareVersions(v, upper) < 0];
		}
		case '~': {
			const upper = bump(spec.parts, spec.parts.length > 1 ? 1 : 0);
			return [atLeast, (v) => compareVersions(v, upper) < 0];
		}
		case '~>': {
			const upper = bump(spec.parts, Math.max(0, spec.parts.length - 2));
			return [atLeast, (v) => compareVersions(v, upper) < 0];
		}
		default:
			return [
				(v) => spec.parts.every((part, i) => (v.parts[i] ?? 0) === part) && (spec.pre === null || spec.pre === v.pre),
			];
	}
}

function compileAlternative(text) {
	const hyphen = text.match(/^\s*(\S+)\s+-\s+(\S+)\s*$/);
	const normalised = hyphen ? `>=${hyphen[1]} <=${hyphen[2]}` : text.replace(/(<=|>=|~>|<|>|=|\^|~)\s+/g, '$1');
	const tests = normalised.split(/\s+/).filter(Boolean).flatMap(comparatorToTests);
	return (version) => tests.every((test) => test(version));
}

export function compileRange(range) {
	const text = String(range ?? '').trim();
	if (!text) return () => true;
	if (!/\d/.test(text)) {
		const needle = text.toLowerCase();
		return (version) => String(version).toLowerCase().includes(needle);
	}
	const alternatives = text.split('||').map(compileAlternative);
	return (version) => {
		const parsed = parseVersion(version);
		return parsed !== null && alternatives.some((matches) => matches(parsed));
	};
}

export function satisfies(version, range) {
	return compileRange(range)(version);
}

export function compareVersionStrings(a, b) {
	const prefixA = String(a).match(/^\D*/)[0];
	const prefixB = String(b).match(/^\D*/)[0];
	if (prefixA !== prefixB) return prefixA.localeCompare(prefixB);
	const pa = parseVersion(a);
	const pb = parseVersion(b);
	if (pa && pb) return compareVersions(pa, pb) || String(a).localeCompare(String(b));
	if (pa) return 1;
	if (pb) return -1;
	return String(a).localeCompare(String(b));
}
