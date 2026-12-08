import { input, main, setOutput } from './lib/actions.mjs';
import { listOwnerRepos, parseEntries, resolveRepositories, toBatches } from './lib/resolve.mjs';

main(async () => {
	const owner = input('owner', process.env.GITHUB_REPOSITORY_OWNER ?? '');
	const includeArchived = input('include-archived', 'false') === 'true';
	const batchSize = Number.parseInt(input('batch-size', '10'), 10) || 10;
	const entries = parseEntries(input('repositories'), owner);
	if (entries.length === 0) throw new Error('No repositories were provided.');

	const repositories = await resolveRepositories(entries, (account) => listOwnerRepos(account, { includeArchived }));
	if (repositories.length === 0) throw new Error('No repositories matched the provided list.');

	const batches = toBatches(repositories, batchSize);
	console.log(`Resolved ${repositories.length} repositories into ${batches.length} batch(es):`);
	repositories.forEach((repo) => console.log(`  - ${repo}`));

	setOutput('matrix', JSON.stringify({ include: batches }));
	setOutput('count', String(repositories.length));
});
