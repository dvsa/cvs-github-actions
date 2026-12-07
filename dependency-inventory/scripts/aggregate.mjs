import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendSummary, input, main, setOutput, warning } from './lib/actions.mjs';
import { buildInventory, readScans, renderSummary } from './lib/inventory.mjs';
import { renderHtmlReport } from './lib/report.mjs';

main(async () => {
	const inputDir = path.resolve(input('input-dir', 'dependency-inventory-scan'));
	const outputDir = path.resolve(input('output-dir', 'dependency-inventory'));
	const server = process.env.GITHUB_SERVER_URL || 'https://github.com';

	const inventory = buildInventory(await readScans(inputDir), {
		repository: process.env.GITHUB_REPOSITORY ?? null,
		workflow: process.env.GITHUB_WORKFLOW ?? null,
		runId: process.env.GITHUB_RUN_ID ?? null,
		runUrl: process.env.GITHUB_RUN_ID ? `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
	});

	const summary = renderSummary(inventory);
	await fs.mkdir(outputDir, { recursive: true });
	await fs.writeFile(path.join(outputDir, 'inventory.json'), JSON.stringify(inventory));
	await fs.writeFile(path.join(outputDir, 'summary.md'), summary);
	await fs.writeFile(path.join(outputDir, 'report.html'), renderHtmlReport(inventory));
	appendSummary(summary);

	const failed = inventory.repos.filter((repo) => repo.error).length;
	setOutput('repository-count', String(inventory.repos.length));
	setOutput('failed-count', String(failed));
	console.log(`Inventory: ${inventory.repos.length} repositories, ${inventory.packages.length} packages, ${failed} failed scan(s).`);

	if (inventory.repos.length === 0 || failed === inventory.repos.length) {
		throw new Error('No repositories were scanned successfully; check the token has read access to the repositories.');
	}
	if (failed > 0) warning(`${failed} repository scan(s) failed; see the job summary.`);
});
