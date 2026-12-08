import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseEntries, resolveRepositories, toBatches } from '../lib/resolve.mjs';

describe('resolveRepositories', () => {
	const listRepos = async (owner) => (owner === 'dvsa' ? ['cvs-svc-a', 'cvs-svc-b', 'cvs-svc-legacy', 'cvs-app-mobile', 'other'] : ['tool']);

	it('expands globs, keeps explicit names and applies exclusions', async () => {
		const entries = parseEntries('cvs-svc-*  # services\n!cvs-svc-legacy, cvs-app-mobile\nacme/tool\nCVS-SVC-A', 'dvsa');
		assert.deepEqual(await resolveRepositories(entries, listRepos), ['acme/tool', 'dvsa/cvs-app-mobile', 'dvsa/cvs-svc-a', 'dvsa/cvs-svc-b']);
	});

	it('rejects entries without an owner', () => {
		assert.throws(() => parseEntries('some-repo', ''), /Invalid repository entry/);
	});
});

describe('toBatches', () => {
	it('splits repositories into zero-padded batches', () => {
		const batches = toBatches(Array.from({ length: 21 }, (_, i) => `o/r${i}`), 2);
		assert.equal(batches.length, 11);
		assert.equal(batches[0].batch, '01');
		assert.equal(batches[10].repositories, 'o/r20');
	});

	it('grows the batch size to stay within the matrix job limit', () => {
		assert.equal(toBatches(Array.from({ length: 1000 }, (_, i) => `o/r${i}`), 1).length, 250);
	});
});
