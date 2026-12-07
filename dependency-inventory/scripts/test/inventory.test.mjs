import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildInventory } from '../lib/inventory.mjs';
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
