import { execFile } from 'node:child_process';
import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fetchDependabotAlerts, normaliseDependabot } from './dependabot.mjs';
import { getToken, requestJson } from './github.mjs';
import { extractRuntimes } from './runtimes.mjs';
import { normaliseGrype } from './grype.mjs';
import { normaliseSyft } from './syft.mjs';

const exec = promisify(execFile);
const TIMEOUT_MS = 15 * 60 * 1000;

async function scanRepository(repository, { syft, grype, dependabot, workDir, serverUrl, token }) {
	const basicAuth = Buffer.from(`x-access-token:${token}`).toString('base64');
	const redact = (text) => String(text).replaceAll(token, '***').replaceAll(basicAuth, '***');
	const result = { repository, scannedAt: new Date().toISOString(), languages: [], runtimes: [], packages: [] };
	const dir = await fs.mkdtemp(path.join(workDir, 'repo-'));
	const sbomFile = `${dir}.syft.json`;
	const grypeFile = `${dir}.grype.json`;
	try {
		const meta = await requestJson(`/repos/${repository}`);
		Object.assign(result, {
			repository: meta.full_name,
			url: meta.html_url,
			defaultBranch: meta.default_branch,
			pushedAt: meta.pushed_at,
			archived: meta.archived,
			visibility: meta.visibility,
		});
		const languages = await requestJson(`/repos/${repository}/languages`);
		result.languages = Object.entries(languages)
			.sort(([, a], [, b]) => b - a)
			.map(([name]) => name);

		// The auth header is passed through the environment so it never appears in command lines or errors.
		await exec('git', ['clone', '--depth', '1', '--single-branch', '--no-tags', '--quiet', `${serverUrl}/${meta.full_name}.git`, dir], {
			timeout: TIMEOUT_MS,
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: '0',
				GIT_LFS_SKIP_SMUDGE: '1',
				GIT_CONFIG_COUNT: '1',
				GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
				GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basicAuth}`,
			},
		});
		try {
			result.commit = (await exec('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
		} catch {
			return result; // Empty repository: nothing to scan
		}

		await exec(syft, ['scan', `dir:${dir}`, '--quiet', '--select-catalogers', '-binary', '--output', `syft-json=${sbomFile}`], {
			cwd: dir,
			timeout: TIMEOUT_MS,
			maxBuffer: 64 * 1024 * 1024,
			env: { ...process.env, SYFT_CHECK_FOR_APP_UPDATE: 'false' },
		});
		const sbom = JSON.parse(await fs.readFile(sbomFile, 'utf8'));
		result.packages = normaliseSyft(sbom, [dir, realpathSync(dir)]);
		result.runtimes = await extractRuntimes(dir);

		if (grype) {
			try {
				await exec(grype, [`sbom:${sbomFile}`, '--quiet', '--output', 'json', '--file', grypeFile], {
					cwd: dir,
					timeout: TIMEOUT_MS,
					env: { ...process.env, GRYPE_CHECK_FOR_APP_UPDATE: 'false', GRYPE_DB_AUTO_UPDATE: 'false' },
				});
				const { db, advisories, matches } = normaliseGrype(JSON.parse(await fs.readFile(grypeFile, 'utf8')));
				Object.assign(result, { vulnerabilityDb: db, advisories, matches });
			} catch (error) {
				result.vulnerabilityError = redact(error.stderr || error.message).trim().split('\n')[0];
			}
		}

		if (dependabot) {
			try {
				result.dependabot = normaliseDependabot(await fetchDependabotAlerts(meta.full_name));
			} catch (error) {
				result.dependabotStatus = error.code ?? 'error';
				result.dependabotError = redact(error.message);
			}
		}
	} catch (error) {
		result.error = redact(error.status === 404 ? 'Repository not found or token lacks access' : error.stderr || error.message)
			.trim()
			.split('\n')[0];
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
		await fs.rm(sbomFile, { force: true });
		await fs.rm(grypeFile, { force: true });
	}
	return result;
}

/** Downloads/updates the grype vulnerability database once, so parallel scans don't race to update it. */
export async function updateGrypeDb(grype) {
	await exec(grype, ['db', 'update'], { timeout: TIMEOUT_MS, env: { ...process.env, GRYPE_CHECK_FOR_APP_UPDATE: 'false' } });
}

/**
 * Scans repositories in parallel, writing one JSON result per repository into outputDir.
 * Pass `grype` (a path to the binary) to also match packages against known vulnerabilities, and `dependabot` to read
 * open Dependabot alerts (which say whether each vulnerable package is a direct or transitive dependency).
 */
export async function scanRepositories(repositories, { outputDir, syft = 'syft', grype = null, dependabot = false, concurrency = 3, onResult = () => {} }) {
	if (grype) await updateGrypeDb(grype);
	const options = {
		syft,
		grype,
		dependabot,
		token: getToken(),
		serverUrl: process.env.GITHUB_SERVER_URL || 'https://github.com',
		workDir: await fs.mkdtemp(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'dependency-inventory-')),
	};
	await fs.mkdir(outputDir, { recursive: true });

	const queue = [...repositories];
	const results = [];
	const worker = async () => {
		while (queue.length > 0) {
			const started = Date.now();
			const result = await scanRepository(queue.shift(), options);
			await fs.writeFile(path.join(outputDir, `${result.repository.replace('/', '__')}.json`), JSON.stringify(result));
			results.push(result);
			onResult(result, ((Date.now() - started) / 1000).toFixed(1));
		}
	};
	try {
		await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, repositories.length)) }, worker));
	} finally {
		await fs.rm(options.workDir, { recursive: true, force: true });
	}
	return results;
}
