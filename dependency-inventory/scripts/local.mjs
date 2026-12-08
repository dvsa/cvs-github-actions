#!/usr/bin/env node
/**
 * Runs the dependency inventory locally and writes inventory.json, summary.md, report.html and (optionally) report.pdf.
 *
 *   node dependency-inventory/scripts/local.mjs --repos 'cvs-*,!cvs-svc-legacy' --owner dvsa --pdf
 *
 * Requires git, syft (https://github.com/anchore/syft, e.g. `brew install syft`) and either GH_TOKEN or the gh CLI.
 * Vulnerabilities are included when grype (https://github.com/anchore/grype, e.g. `brew install grype`) is installed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildInventory, renderSummary } from './lib/inventory.mjs';
import { renderHtmlReport } from './lib/report.mjs';
import { listOwnerRepos, parseEntries, resolveRepositories } from './lib/resolve.mjs';
import { scanRepositories } from './lib/scan.mjs';

const { values: args } = parseArgs({
	options: {
		repos: { type: 'string' },
		owner: { type: 'string', default: 'dvsa' },
		out: { type: 'string', default: 'dependency-inventory-report' },
		title: { type: 'string', default: 'Dependency inventory' },
		concurrency: { type: 'string', default: '6' },
		'include-archived': { type: 'boolean', default: false },
		pdf: { type: 'boolean', default: false },
		syft: { type: 'string', default: process.env.SYFT || 'syft' },
		grype: { type: 'string', default: process.env.GRYPE || 'grype' },
		'no-vulns': { type: 'boolean', default: false },
		'no-dependabot': { type: 'boolean', default: false },
		help: { type: 'boolean', short: 'h', default: false },
	},
});

const USAGE = `Usage: node local.mjs --repos <list> [--owner dvsa] [--out dir] [--title text] [--pdf] [--include-archived] [--concurrency 6] [--syft path] [--grype path] [--no-vulns] [--no-dependabot]

  --repos          Repositories/globs separated by commas or spaces, e.g. 'cvs-svc-*,cvs-app-mobile,!cvs-svc-legacy'
  --pdf            Also print report.html to report.pdf using a local Chrome/Chromium (set CHROME_PATH to override)
  --no-vulns       Skip the grype vulnerability scan
  --no-dependabot  Don't read Dependabot alerts (used to tell direct from transitive dependencies)`;

function findChrome() {
	const candidates = [
		process.env.CHROME_PATH,
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		'/Applications/Chromium.app/Contents/MacOS/Chromium',
		'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
		'/usr/bin/google-chrome',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser',
	].filter(Boolean);
	return candidates.find((candidate) => existsSync(candidate));
}

async function run() {
	if (args.help || !args.repos) {
		console.log(USAGE);
		process.exitCode = args.help ? 0 : 1;
		return;
	}

	if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
		try {
			process.env.GH_TOKEN = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
		} catch {
			throw new Error('Set GH_TOKEN or log in with `gh auth login`.');
		}
	}
	try {
		execFileSync(args.syft, ['version'], { stdio: 'ignore' });
	} catch {
		throw new Error(`syft not found ("${args.syft}"). Install it with \`brew install syft\` or see https://github.com/anchore/syft#installation.`);
	}

	let grype = null;
	if (!args['no-vulns']) {
		try {
			execFileSync(args.grype, ['version'], { stdio: 'ignore' });
			grype = args.grype;
		} catch {
			console.warn(`grype not found ("${args.grype}") – skipping the vulnerability scan. Install it with \`brew install grype\`.`);
		}
	}

	const entries = parseEntries(args.repos, args.owner);
	const repositories = await resolveRepositories(entries, (owner) => listOwnerRepos(owner, { includeArchived: args['include-archived'] }));
	if (repositories.length === 0) throw new Error('No repositories matched.');
	console.log(`Scanning ${repositories.length} repositories${grype ? ' (with vulnerabilities – the first run downloads the grype database)' : ''}…`);

	const outDir = path.resolve(args.out);
	const scanDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dependency-inventory-scan-'));
	let done = 0;
	try {
		const scans = await scanRepositories(repositories, {
			outputDir: scanDir,
			syft: args.syft,
			grype,
			dependabot: !args['no-dependabot'],
			concurrency: Number.parseInt(args.concurrency, 10) || 6,
			onResult: (result) => {
				done++;
				const vulns = result.matches ? `, ${Object.keys(result.advisories).length} advisories` : result.vulnerabilityError ? ` (vulnerability scan failed: ${result.vulnerabilityError})` : '';
				const dependabot = result.dependabotError ? ` (${result.dependabotError})` : '';
				const status = result.error ? `✖ ${result.error}` : `✔ ${result.packages.length} packages${vulns}${dependabot}`;
				console.log(`[${done}/${repositories.length}] ${result.repository} ${status}`);
			},
		});

		if (!args['no-dependabot']) {
			const readable = scans.filter((scan) => Array.isArray(scan.dependabot)).length;
			const disabled = scans.filter((scan) => scan.dependabotStatus === 'disabled').map((scan) => scan.repository);
			console.log(`\nDependabot alerts read for ${readable}/${scans.length} repositories${readable < scans.length ? ' – direct/transitive shows as unknown for the rest' : ''}.`);
			if (disabled.length) console.log(`⚠️  Dependabot alerts are DISABLED on ${disabled.length}: ${disabled.join(', ')}`);
		}
		const inventory = buildInventory(scans, { repository: null, workflow: 'local', runId: null, runUrl: null });
		await fs.mkdir(outDir, { recursive: true });
		await fs.writeFile(path.join(outDir, 'inventory.json'), JSON.stringify(inventory));
		await fs.writeFile(path.join(outDir, 'summary.md'), renderSummary(inventory));
		const htmlFile = path.join(outDir, 'report.html');
		await fs.writeFile(htmlFile, renderHtmlReport(inventory, { title: args.title }));
		console.log(`\nWrote ${path.join(outDir, 'inventory.json')}\nWrote ${htmlFile}`);

		if (args.pdf) {
			const chrome = findChrome();
			if (!chrome) throw new Error('No Chrome/Chromium found for PDF output; set CHROME_PATH.');
			const pdfFile = path.join(outDir, 'report.pdf');
			execFileSync(chrome, ['--headless', '--disable-gpu', '--no-pdf-header-footer', `--print-to-pdf=${pdfFile}`, `file://${htmlFile}`], { stdio: 'ignore' });
			console.log(`Wrote ${pdfFile}`);
		}
	} finally {
		await fs.rm(scanDir, { recursive: true, force: true });
	}
}

run().catch((error) => {
	console.error(`Error: ${error.message}`);
	process.exitCode = 1;
});
