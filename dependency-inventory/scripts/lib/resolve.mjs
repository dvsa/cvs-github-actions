import { paginate } from './github.mjs';

export const MAX_MATRIX_JOBS = 256;

/** Lists repository names for an organisation (or user), excluding archived repositories unless requested. */
export async function listOwnerRepos(owner, { includeArchived = false } = {}) {
	let repos;
	try {
		repos = await paginate(`/orgs/${owner}/repos?type=all&per_page=100`);
	} catch (error) {
		if (error.status !== 404) throw error;
		repos = await paginate(`/users/${owner}/repos?type=owner&per_page=100`);
	}
	return repos.filter((repo) => includeArchived || !repo.archived).map((repo) => repo.name);
}

export function parseEntries(text, defaultOwner) {
	return text
		.split(/\r?\n/)
		.map((line) => line.replace(/#.*$/, ''))
		.flatMap((line) => line.split(/[\s,]+/))
		.filter(Boolean)
		.map((raw) => {
			const negate = raw.startsWith('!');
			const value = negate ? raw.slice(1) : raw;
			const [owner, name] = value.includes('/') ? value.split('/', 2) : [defaultOwner, value];
			if (!owner || !name) {
				throw new Error(`Invalid repository entry "${raw}" (expected "repo", "owner/repo" or a glob such as "cvs-svc-*")`);
			}
			return { negate, owner: owner.toLowerCase(), name: name.toLowerCase(), glob: /[*?]/.test(name) };
		});
}

export function globToRegExp(glob) {
	const source = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
	return new RegExp(`^${source}$`, 'i');
}

/**
 * Expands entries into a sorted, de-duplicated list of "owner/repo" names.
 * Globs only match repositories returned by listRepos (which should exclude archived/empty repos
 * as required); explicitly named repositories are always included.
 */
export async function resolveRepositories(entries, listRepos) {
	const owners = [...new Set(entries.filter((entry) => entry.glob).map((entry) => entry.owner))];
	const reposByOwner = new Map();
	for (const owner of owners) {
		reposByOwner.set(owner, await listRepos(owner));
	}

	const selected = new Set();
	for (const entry of entries) {
		const matcher = globToRegExp(entry.name);
		const matches = entry.glob
			? reposByOwner.get(entry.owner).filter((name) => matcher.test(name)).map((name) => `${entry.owner}/${name.toLowerCase()}`)
			: [`${entry.owner}/${entry.name}`];

		if (entry.negate) {
			for (const full of [...selected]) {
				const [owner, name] = full.split('/');
				if (owner === entry.owner && matcher.test(name)) selected.delete(full);
			}
		} else {
			matches.forEach((full) => selected.add(full));
		}
	}
	return [...selected].sort();
}

export function toBatches(repos, requestedSize) {
	const size = Math.max(1, requestedSize, Math.ceil(repos.length / MAX_MATRIX_JOBS));
	const batches = [];
	for (let i = 0; i < repos.length; i += size) {
		batches.push(repos.slice(i, i + size));
	}
	const width = String(batches.length).length;
	return batches.map((batch, index) => ({ batch: String(index + 1).padStart(width, '0'), repositories: batch.join(' ') }));
}
