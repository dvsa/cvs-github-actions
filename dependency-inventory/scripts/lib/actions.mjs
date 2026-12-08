import { appendFileSync } from 'node:fs';

export function input(name, fallback = '') {
	const value = process.env[`INPUT_${name.replace(/-/g, '_').toUpperCase()}`];
	return value === undefined || value === '' ? fallback : value;
}

export function setOutput(name, value) {
	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
	} else {
		console.log(`[output] ${name}=${value}`);
	}
}

export function appendSummary(markdown) {
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

export function warning(message) {
	console.log(`::warning::${String(message).replace(/\r?\n/g, ' ')}`);
}

export async function main(fn) {
	try {
		await fn();
	} catch (error) {
		console.log(`::error::${String(error.message).replace(/\r?\n/g, ' ')}`);
		process.exitCode = 1;
	}
}
