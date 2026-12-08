import { input, main, warning } from './lib/actions.mjs';
import { scanRepositories } from './lib/scan.mjs';

main(async () => {
	await scanRepositories(input('repositories').split(/[\s,]+/).filter(Boolean), {
		outputDir: input('output-dir', 'dependency-inventory-scan'),
		syft: input('syft', 'syft'),
		grype: input('grype') || null,
		dependabot: input('dependabot', 'true') === 'true',
		concurrency: Number.parseInt(input('concurrency', '3'), 10) || 3,
		onResult: (result, seconds) => {
			if (result.error) {
				warning(`${result.repository}: ${result.error}`);
			} else {
				console.log(`✔ ${result.repository}: ${result.packages.length} packages, ${result.runtimes.length} runtime/technology entries, ${result.matches?.length ?? 0} vulnerability matches (${seconds}s)`);
			}
			if (result.vulnerabilityError) warning(`${result.repository}: vulnerability scan failed: ${result.vulnerabilityError}`);
			if (result.dependabotError) console.log(`  ${result.repository}: ${result.dependabotError}`);
		},
	});
});
