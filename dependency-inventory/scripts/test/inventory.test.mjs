import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normaliseDependabot } from '../lib/dependabot.mjs';
import { normaliseGrype } from '../lib/grype.mjs';
import { buildInventory, renderSummary } from '../lib/inventory.mjs';
import { renderHtmlReport } from '../lib/report.mjs';
import { normaliseSyft } from '../lib/syft.mjs';

describe('normaliseSyft', () => {
	it('relativises paths and merges duplicate artifacts', () => {
		const doc = {
			artifacts: [
				{ type: 'npm', name: 'axios', version: '1.7.0', locations: [{ path: '/tmp/repo/package-lock.json' }] },
				{ type: 'npm', name: 'axios', version: '1.7.0', locations: [{ path: '/private/tmp/repo/api/package-lock.json' }] },
				{ type: 'github-action', name: 'actions/checkout', version: '', locations: [{ path: '/tmp/repo/.github/workflows/ci.yml' }] },
			],
		};
		assert.deepEqual(normaliseSyft(doc, ['/tmp/repo', '/private/tmp/repo']), [
			{ type: 'github-action', name: 'actions/checkout', version: 'UNKNOWN', paths: ['.github/workflows/ci.yml'] },
			{ type: 'npm', name: 'axios', version: '1.7.0', paths: ['package-lock.json', 'api/package-lock.json'] },
		]);
	});
});

const grypeMatch = (overrides = {}) => ({
	artifact: { type: 'npm', name: 'lodash', version: '4.17.20' },
	vulnerability: {
		id: 'GHSA-aaaa',
		severity: 'high',
		description: 'Short title',
		risk: 12.345,
		cvss: [{ metrics: { baseScore: 7.2 } }],
		fix: { state: 'fixed', versions: ['4.17.21'] },
		...overrides,
	},
	relatedVulnerabilities: [
		{ id: 'CVE-2021-1', description: 'A much longer CVE description', cvss: [{ metrics: { baseScore: 9.1 } }], epss: [{ epss: 0.123456, percentile: 0.98 }] },
	],
});

describe('normaliseGrype', () => {
	it('merges related CVE data, flags known-exploited advisories and dedupes matches', () => {
		const kev = { knownExploited: [{ dateAdded: '2025-03-18', knownRansomwareCampaignUse: 'Unknown' }] };
		const result = normaliseGrype({ matches: [grypeMatch(kev), grypeMatch(kev)], descriptor: { db: { status: { built: '2026-01-01T00:00:00Z' } } } });
		assert.equal(result.db, '2026-01-01T00:00:00Z');
		assert.deepEqual(result.matches, [{ type: 'npm', name: 'lodash', version: '4.17.20', id: 'GHSA-aaaa', fixState: 'fixed', fixVersions: ['4.17.21'] }]);
		const advisory = result.advisories['GHSA-aaaa'];
		assert.equal(advisory.severity, 'High');
		assert.deepEqual(advisory.aliases, ['CVE-2021-1']);
		assert.equal(advisory.title, 'Short title');
		assert.equal(advisory.description, 'A much longer CVE description');
		assert.equal(advisory.cvss, 9.1);
		assert.equal(advisory.epss, 0.12346);
		assert.equal(advisory.risk, 12.35);
		assert.equal(advisory.kev.dateAdded, '2025-03-18');
	});
});

describe('buildInventory', () => {
	it('indexes packages by version with repository and interned path references', () => {
		const inventory = buildInventory([
			{ repository: 'dvsa/b', packages: [{ type: 'npm', name: 'axios', version: '1.7.0', paths: ['package-lock.json'] }] },
			{ repository: 'dvsa/a', packages: [{ type: 'npm', name: 'axios', version: '1.10.0', paths: ['package-lock.json'] }] },
			{ repository: 'dvsa/c', error: 'boom' },
		]);
		assert.deepEqual(inventory.repos.map((repo) => repo.name), ['dvsa/a', 'dvsa/b', 'dvsa/c']);
		assert.deepEqual(inventory.paths, ['package-lock.json']);
		assert.deepEqual(inventory.packages, [{ type: 'npm', name: 'axios', versions: { '1.10.0': [[0, 0]], '1.7.0': [[1, 0]] } }]);
		assert.equal(inventory.repos[2].error, 'boom');
	});
});

describe('vulnerabilities', () => {
	const lodash = { type: 'npm', name: 'lodash', version: '4.17.20', paths: ['package-lock.json'] };
	const scan = (repository, matches) => ({ repository, packages: [lodash], ...normaliseGrype({ matches }) });
	const inventory = buildInventory([
		scan('dvsa/a', [grypeMatch(), grypeMatch({ id: 'GHSA-bbbb', severity: 'Critical', fix: { state: 'not-fixed', versions: [] }, knownExploited: [{ dateAdded: '2025-01-01' }] })]),
		scan('dvsa/b', [grypeMatch()]),
		{ repository: 'dvsa/c', packages: [lodash] },
	]);

	it('attributes advisories to every scanned repository using the vulnerable version', () => {
		assert.deepEqual(inventory.advisories.map((advisory) => advisory.id), ['GHSA-aaaa', 'GHSA-bbbb']);
		assert.deepEqual(inventory.packages[0].advisories, { '4.17.20': [[0, 'fixed', '4.17.21'], [1, 'not-fixed']] });
		assert.deepEqual(inventory.repos[0].vulnerabilities.counts, { Critical: 1, High: 1, Medium: 0, Low: 0, Negligible: 0, Unknown: 0, kev: 1, fixable: 1, total: 2 });
		assert.equal(inventory.repos[1].vulnerabilities.counts.total, 2);
		assert.equal(inventory.repos[2].vulnerabilities.scanned, false);
		assert.equal(inventory.repos[2].vulnerabilities.counts.total, 0);
	});

	it('lists known-exploited advisories in the job summary', () => {
		const summary = renderSummary(inventory);
		assert.match(summary, /\| 1 \| 1 \| 0 \| 0 \| 1 \|/);
		assert.match(summary, /GHSA-bbbb \/ CVE-2021-1 \| lodash@4\.17\.20 \| none \| dvsa\/a, dvsa\/b \|/);
	});

	it('renders the explorer, drill-down drawer and per-repository severities in the report', () => {
		const html = renderHtmlReport(inventory);
		assert.equal(html.match(/<\/script>/g).length, 2);
		assert.ok(html.includes('id="vulnerabilities"'));
		assert.ok(html.includes('<dialog id="drawer"'));
		assert.ok(html.includes('href="#vuln=GHSA-bbbb"'));
		assert.ok(html.includes('href="#repo=dvsa%2Fa"'));
		assert.ok(!renderHtmlReport(buildInventory([{ repository: 'dvsa/c', packages: [lodash] }])).includes('id="vulnerabilities"'));
	});

	it('degrades gracefully when Dependabot alerts are missing for some or all repositories', () => {
		const disabled = 'Dependabot alerts are disabled for this repository';
		const noAccess = 'The token lacks the "Dependabot alerts: read" permission';
		const partial = buildInventory([
			{ ...scan('dvsa/a', [grypeMatch()]), dependabot: [] },
			{ ...scan('dvsa/b', [grypeMatch()]), url: 'https://github.com/dvsa/b', dependabotStatus: 'disabled', dependabotError: disabled },
			{ ...scan('dvsa/c', [grypeMatch()]), dependabotError: noAccess },
		]);
		const html = renderHtmlReport(partial);
		assert.ok(html.includes('id="vdep"'));
		assert.ok(html.includes('Dependabot alerts are disabled: b; The token lacks the &quot;Dependabot alerts: read&quot; permission: c.'));
		assert.deepEqual(partial.repos.map((repo) => repo.dependabot.status), ['enabled', 'disabled', 'error']);
		const summary = renderSummary(partial);
		assert.match(summary, /### ⚠️ Dependabot alerts disabled\n\n.*1 of 3 repositories.*: dvsa\/b\n/);
		assert.match(summary, /Couldn't check Dependabot alerts for 1 repository – The token lacks .* permission: dvsa\/c/);
		const callout = html.match(/<div class="banner warn dependabot-off">.*?<\/div><\/div>/s)[0];
		assert.match(callout, /disabled on 1 of 3 repositories/);
		assert.ok(callout.includes('href="https://github.com/dvsa/b/settings/security_analysis"'));
		assert.ok(!callout.includes('dvsa/c'));
		assert.ok(html.includes('<th>Dependabot</th>'));

		const none = renderHtmlReport(buildInventory([{ ...scan('dvsa/c', [grypeMatch()]), dependabotError: noAccess }]));
		assert.ok(!none.includes('id="vdep"'));
		assert.ok(none.includes('Direct/transitive labels are unavailable'));
		assert.ok(!none.includes('dependabot-off'));
		const notRequested = renderHtmlReport(buildInventory([scan('dvsa/a', [grypeMatch()])]));
		assert.ok(!notRequested.includes('id="vdep"'));
		assert.doesNotMatch(notRequested.match(/<p class="muted db-note">.*?<\/p>/)[0], /Dependabot/);
		assert.ok(!notRequested.includes('<th>Dependabot</th>'));
	});
});

describe('dependabot relationships', () => {
	const alert = (number, manifest, name, relationship, scope = 'runtime') => ({ number, dependency: { package: { ecosystem: 'npm', name }, manifest_path: manifest, relationship, scope } });

	it('merges alerts per manifest and package, preferring direct and runtime', () => {
		const result = normaliseDependabot([
			alert(7, 'package-lock.json', 'qs', 'transitive', 'development'),
			alert(3, 'package-lock.json', 'qs', 'direct'),
			alert(9, 'website/package-lock.json', 'qs', 'transitive'),
		]);
		assert.deepEqual(result, [
			{ path: 'package-lock.json', name: 'qs', ecosystem: 'npm', relationship: 'direct', scope: 'runtime', alerts: [3, 7] },
			{ path: 'website/package-lock.json', name: 'qs', ecosystem: 'npm', relationship: 'transitive', scope: 'runtime', alerts: [9] },
		]);
	});

	it('labels package occurrences by manifest, across ecosystem naming differences', () => {
		const inventory = buildInventory([
			{
				repository: 'dvsa/a',
				packages: [
					{ type: 'npm', name: 'qs', version: '6.0.0', paths: ['package-lock.json', 'website/package-lock.json'] },
					{ type: 'java-archive', name: 'log4j-core', version: '2.14.1', paths: ['pom.xml'] },
				],
				dependabot: normaliseDependabot([
					alert(1, 'website/package-lock.json', 'qs', 'transitive', 'development'),
					{ number: 2, dependency: { package: { ecosystem: 'maven', name: 'org.apache.logging.log4j:log4j-core' }, manifest_path: 'pom.xml', relationship: 'direct', scope: 'runtime' } },
				]),
			},
			{ repository: 'dvsa/b', packages: [{ type: 'npm', name: 'qs', version: '6.0.0', paths: ['package-lock.json'] }], dependabotError: 'Dependabot alerts are disabled for this repository' },
			{ repository: 'dvsa/c', packages: [] },
		]);
		const [log4j, qs] = inventory.packages;
		assert.deepEqual(qs.relationships, { '6.0.0': [[0, inventory.paths.indexOf('website/package-lock.json'), 'transitive', 'development', 1]] });
		assert.deepEqual(log4j.relationships, { '2.14.1': [[0, inventory.paths.indexOf('pom.xml'), 'direct', 'runtime', 2]] });
		assert.deepEqual(inventory.repos.map((repo) => repo.dependabot), [
			{ status: 'enabled', scanned: true, error: null, alerts: 2 },
			{ status: 'disabled', scanned: false, error: 'Dependabot alerts are disabled for this repository', alerts: 0 },
			undefined,
		]);
	});
});

describe('renderHtmlReport', () => {
	it('escapes repository data in markup and the embedded JSON', () => {
		const inventory = buildInventory([
			{
				repository: 'dvsa/evil',
				url: 'https://github.com/dvsa/evil',
				languages: ['<b>x</b>'],
				runtimes: [{ type: 'container', name: 'node', version: '</script><script>alert(1)</script>', paths: ['Dockerfile'] }],
				packages: [{ type: 'npm', name: '</script>', version: '1.0.0', paths: ['package-lock.json'] }],
			},
		]);
		const html = renderHtmlReport(inventory, { title: '<Title>' });
		assert.equal(html.match(/<\/script>/g).length, 2);
		assert.ok(html.includes('&lt;Title&gt;'));
		assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
		const json = html.match(/<script type="application\/json" id="inventory-data">([^]*?)<\/script>/)[1];
		assert.equal(JSON.parse(json).packages[0].name, '</script>');
	});
});
