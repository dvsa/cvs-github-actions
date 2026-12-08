import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareVersionStrings, satisfies } from '../lib/version-range.mjs';

describe('satisfies', () => {
	const cases = [
		['4.17.20', '<4.17.21', true],
		['4.17.21', '<4.17.21', false],
		['1.7.9', '>=1.0.0 <1.8.2', true],
		['1.8.2', '>= 1.0.0 < 1.8.2', false],
		['4.17.21', '4.17', true],
		['4.18.0', '4.17.x', false],
		['1.2.9', '~1.2.3', true],
		['1.3.0', '~1.2.3', false],
		['1.9.0', '^1.2.3', true],
		['2.0.0', '^1.2.3', false],
		['0.2.9', '^0.2.3', true],
		['0.3.0', '^0.2.3', false],
		['1.9.0', '~> 1.2', true],
		['2.0.0', '~> 1.2', false],
		['1.4.5', '1.2 - 1.4', true],
		['1.5.0', '1.2 - 1.4', false],
		['1.4.9', '>1.4', false],
		['1.5.0', '>1.4', true],
		['5.0.0', '<2 || >=5', true],
		['2.0.0-beta.1', '<2.0.0', true],
		['nodejs18.x', '<20', true],
		['nodejs20.x', '<20', false],
		['python3.10', '3.10', true],
		['20-alpine', '<20', false],
		['20-alpine', 'alpine', true],
		['sha256:abc', '<1', false],
	];
	for (const [version, range, expected] of cases) {
		it(`${version} ${expected ? 'satisfies' : 'does not satisfy'} "${range}"`, () => {
			assert.equal(satisfies(version, range), expected);
		});
	}

	it('matches everything for an empty range', () => {
		assert.equal(satisfies('anything', ''), true);
	});
});

describe('compareVersionStrings', () => {
	it('orders numerically and groups version families', () => {
		const sorted = ['python3.10', 'nodejs4.3', 'nodejs22.x', 'nodejs18.x', 'python3.9'].sort(compareVersionStrings);
		assert.deepEqual(sorted, ['nodejs4.3', 'nodejs18.x', 'nodejs22.x', 'python3.9', 'python3.10']);
	});
});
