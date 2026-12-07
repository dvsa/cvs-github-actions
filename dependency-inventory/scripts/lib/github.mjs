const API_URL = process.env.GITHUB_API_URL || 'https://api.github.com';
const MAX_ATTEMPTS = 4;

export function getToken() {
	const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
	if (!token) {
		throw new Error('A GitHub token is required (set GH_TOKEN).');
	}
	return token;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(res, attempt) {
	const retryAfter = Number(res.headers.get('retry-after'));
	if (retryAfter > 0) return retryAfter * 1000;
	const reset = Number(res.headers.get('x-ratelimit-reset'));
	if (res.headers.get('x-ratelimit-remaining') === '0' && reset > 0) {
		return Math.max(reset * 1000 - Date.now(), 1000) + 1000;
	}
	return 2 ** attempt * 1000;
}

export async function request(path) {
	const url = path.startsWith('http') ? path : `${API_URL}${path}`;
	for (let attempt = 1; ; attempt++) {
		const res = await fetch(url, {
			headers: {
				authorization: `Bearer ${getToken()}`,
				accept: 'application/vnd.github+json',
				'x-github-api-version': '2022-11-28',
				'user-agent': 'dvsa-dependency-inventory',
			},
		});
		const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
		if (retryable && attempt < MAX_ATTEMPTS) {
			await sleep(retryDelay(res, attempt));
			continue;
		}
		return res;
	}
}

export async function requestJson(path) {
	const res = await request(path);
	if (!res.ok) {
		const error = new Error(`GitHub API ${res.status} for ${path}`);
		error.status = res.status;
		throw error;
	}
	return res.json();
}

export async function paginate(path) {
	const results = [];
	let next = path;
	while (next) {
		const res = await request(next);
		if (!res.ok) {
			const error = new Error(`GitHub API ${res.status} for ${next}`);
			error.status = res.status;
			error.apiMessage = (await res.json().catch(() => null))?.message ?? null;
			throw error;
		}
		results.push(...(await res.json()));
		next = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
	}
	return results;
}
