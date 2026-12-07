import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	chooseTarget,
	commitMessage,
	compareVerification,
	defaultBranchName,
	failureSignature,
	planNpmProject,
	renderPrBody,
	severitiesFrom,
	updateManifest,
} from '../lib/fix.mjs';

const finding = (name, version, id, fixVersions, { severity = 'High', path = 'package-lock.json', fixState = 'fixed', type = 'npm' } = {}) => ({ path, type, name, version, id, severity, fixState, fixVersions });
const lockWith = (versions) => ({ packages: Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])) });

describe('chooseTarget', () => {
	it('prefers the lowest semver-compatible fix per advisory and the highest across advisories', () => {
		assert.deepEqual(chooseTarget('6.15.2', [['6.16.0'], ['6.16.1', '7.0.0']]), { target: '6.16.1', major: false });
		assert.deepEqual(chooseTarget('11.1.0', [['13.0.7'], ['14.0.6']]), { target: '14.0.6', major: true });
		assert.deepEqual(chooseTarget('0.7.4', [['0.8.0']]), { target: '0.8.0', major: true });
		assert.equal(chooseTarget('2.0.0', [['1.9.0']]), null);
	});
});

describe('planNpmProject', () => {
	const severities = severitiesFrom('medium');

	it('bumps direct dependencies in place and scopes overrides for transitive ones to the vulnerable version', () => {
		const plan = planNpmProject({
			lockfile: 'package-lock.json',
			severities,
			manifest: { dependencies: { axios: '^1.6.0' }, devDependencies: { jest: '29.7.0' } },
			lock: lockWith({ axios: '1.6.0', jest: '29.7.0', qs: '6.15.2' }),
			findings: [
				finding('axios', '1.6.0', 'GHSA-a', ['1.8.2']),
				finding('jest', '29.7.0', 'GHSA-j', ['29.7.1'], { severity: 'Medium' }),
				finding('qs', '6.15.2', 'GHSA-q1', ['6.16.0']),
				finding('qs', '6.15.2', 'GHSA-q2', ['6.16.1']),
				finding('glob', '11.1.0', 'GHSA-g', ['14.0.6']),
				finding('tar', '6.0.0', 'GHSA-t', [], { fixState: 'not-fixed' }),
				finding('lodash', '4.17.20', 'GHSA-l', ['4.17.21'], { severity: 'Low' }),
				finding('qs', '6.15.2', 'GHSA-w', ['6.16.1'], { path: 'website/package-lock.json' }),
			],
		});
		assert.deepEqual(
			plan.bumps.map(({ name, from, to }) => [name, from, to]),
			[
				['axios', '^1.6.0', '^1.8.2'],
				['jest', '29.7.0', '29.7.1'],
			],
		);
		assert.deepEqual(plan.overrides.map(({ key, to, ids }) => [key, to, ids]), [['qs@6.15.2', '^6.16.1', ['GHSA-q1', 'GHSA-q2']]]);
		assert.deepEqual(plan.major.map(({ name, target }) => [name, target]), [['glob', '14.0.6']]);
		assert.deepEqual(plan.unfixable.map(({ name }) => name), ['tar']);
	});

	it('raises an existing plain override, and leaves anything it cannot change safely to a person', () => {
		const plan = planNpmProject({
			lockfile: 'package-lock.json',
			severities,
			manifest: { dependencies: { 'body-parser': '1.20.0', local: 'file:../local' }, overrides: { esbuild: '0.28.2', '@babel/core': { semver: '6.3.1' } } },
			lock: lockWith({ 'body-parser': '1.20.0', local: '1.0.0' }),
			findings: [
				finding('esbuild', '0.28.2', 'GHSA-e', ['0.28.5']),
				finding('@babel/core', '7.20.0', 'GHSA-b', ['7.23.2']),
				finding('body-parser', '1.19.0', 'GHSA-p', ['1.20.3']),
				finding('local', '1.0.0', 'GHSA-x', ['1.0.1']),
			],
		});
		assert.deepEqual(plan.overrides.map(({ key, from, to }) => [key, from, to]), [['esbuild', '0.28.2', '0.28.5']]);
		assert.deepEqual(
			plan.skipped.map(({ name, reason }) => [name, reason]),
			[
				['@babel/core', 'existing override "@babel/core"'],
				['body-parser', 'a nested copy of direct dependency body-parser (1.20.0)'],
				['local', 'direct dependency spec "file:../local" isn\'t a plain version range'],
			],
		);
	});
});

describe('updateManifest', () => {
	it('keeps the indentation and trailing newline', () => {
		const plan = { bumps: [{ section: 'dependencies', name: 'axios', to: '^1.8.2' }], overrides: [{ key: 'qs@6.15.2', to: '^6.16.1' }] };
		assert.equal(updateManifest('{\n\t"dependencies": {\n\t\t"axios": "^1.6.0"\n\t}\n}\n', plan), '{\n\t"dependencies": {\n\t\t"axios": "^1.8.2"\n\t},\n\t"overrides": {\n\t\t"qs@6.15.2": "^6.16.1"\n\t}\n}\n');
		assert.equal(updateManifest('{\n    "dependencies": {\n        "axios": "1.6.0"\n    }\n}', { ...plan, overrides: [] }), '{\n    "dependencies": {\n        "axios": "^1.8.2"\n    }\n}');
	});
});

describe('test verification', () => {
	const jest = (...lines) => `PASS a.spec.ts\n${lines.join('\n')}\nTests: 1 failed`;

	it('ignores failures that already happen on the default branch, but not new ones', () => {
		const before = { ok: false, signature: failureSignature(jest('FAIL tests/integration/db.spec.ts', '  ● db › connects')) };
		assert.deepEqual(failureSignature('\u001b[31m✕ adds numbers (12 ms)\u001b[39m\nnot ok 2 - parses'), ['✕ adds numbers', 'not ok 2 - parses']);
		assert.deepEqual(compareVerification(before, { ok: false, signature: failureSignature(jest('FAIL tests/integration/db.spec.ts', '● db › connects')) }), { status: 'pre-existing', count: 2 });
		assert.deepEqual(compareVerification(before, { ok: false, signature: ['FAIL tests/integration/db.spec.ts', '● db › connects', 'FAIL tests/unit/a.spec.ts'] }), { status: 'regressed', newFailures: ['FAIL tests/unit/a.spec.ts'] });
		assert.deepEqual(compareVerification({ ok: true, signature: [] }, { ok: false, signature: [] }), { status: 'regressed', newFailures: [] });
		assert.equal(compareVerification({ ok: false, signature: [] }, { ok: false, signature: [] }).status, 'failed');
		assert.equal(compareVerification(before, { ok: true, signature: [] }).status, 'passed');
	});
});

describe('naming and descriptions', () => {
	it('defaults the branch to a dated security branch and validates severities', () => {
		assert.equal(defaultBranchName(new Date('2026-12-07T13:00:00Z')), 'security/dependency-fixes-2026-12-07');
		assert.deepEqual(severitiesFrom('HIGH'), ['Critical', 'High']);
		assert.throws(() => severitiesFrom('urgent'), /Unknown severity/);
	});

	it('summarises before/after, changes, what is still open and verification', () => {
		const before = [finding('qs', '6.15.2', 'GHSA-q', ['6.16.1'], { severity: 'Critical' }), finding('glob', '11.1.0', 'GHSA-g', ['14.0.6']), finding('requests', '2.0.0', 'GHSA-r', ['2.32.0'], { type: 'python', path: 'requirements.txt' })];
		const after = before.slice(1);
		const projects = [{ dir: '', auditFix: true, plan: { bumps: [], overrides: [{ key: 'qs@6.15.2', from: null, to: '^6.16.1', ids: ['GHSA-q'] }], major: [{ name: 'glob', version: '11.1.0', target: '14.0.6', ids: ['GHSA-g'] }], skipped: [], unfixable: [] } }];
		const body = renderPrBody({
			repository: 'dvsa/a',
			before,
			after,
			projects,
			severities: ['Critical', 'High'],
			otherFindings: [after[1]],
			verification: [{ dir: '', command: 'npm run test --if-present', result: { status: 'pre-existing', count: 8 } }],
			notes: 'Upgraded glob by hand.\n',
		});
		assert.match(body, /### Notes\n\nUpgraded glob by hand\.\n\n> Overrides/);
		assert.match(body, /\| Before \| 1 \| 2 \| 0 \| 0 \| 3 \|\n\| After \| 0 \| 2 \| 0 \| 0 \| 2 \|/);
		assert.match(body, /override `"qs@6\.15\.2": "\^6\.16\.1"` – transitive, GHSA-q/);
		assert.match(body, /\*\*Needs a major upgrade\*\*: `glob@11\.1\.0` → `14\.0\.6`/);
		assert.match(body, /\*\*Not npm – fix manually\*\*: python requests@2\.0\.0 \(requirements\.txt\) – GHSA-r/);
		assert.match(body, /same failures as the default branch \(none new\) \(8 failing\)/);
		assert.equal(commitMessage(before, after, projects), 'fix(deps): resolve 1 known vulnerability (1 critical)\n\n- root: npm audit fix\n- root: override qs@6.15.2 -> ^6.16.1');
	});
});
