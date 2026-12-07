import { promises as fs } from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'bower_components', '.terraform', '.serverless', 'cdk.out', 'dist', 'coverage', '.next', '.venv', 'venv', '__pycache__', 'target', 'obj', 'Pods']);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 50_000;

const VERSION_FILES = {
	'.nvmrc': 'node',
	'.node-version': 'node',
	'.python-version': 'python',
	'.ruby-version': 'ruby',
	'.java-version': 'java',
	'.terraform-version': 'terraform',
	'.go-version': 'go',
};

const TOOL_ALIASES = { nodejs: 'node', golang: 'go' };

const LAMBDA_RUNTIME = /\bruntime["']?\s*[:=]\s*["']?((?:nodejs|python|java|dotnet|dotnetcore|ruby|go|provided)[\w.]*)/gi;
const CDK_RUNTIME = /\bRuntime\.(NODEJS|PYTHON|JAVA|DOTNET|RUBY|PROVIDED)(?:_([A-Z0-9_]+))?\b/g;
const CI_VERSION = /^\s*-?\s*(node|python|java|go|dotnet|ruby|terraform)[-_]version\s*:\s*(.+?)\s*$/gim;

const unquote = (value) => value.trim().replace(/^["']|["']$/g, '');
const firstLine = (text) => text.split(/\r?\n/).map((line) => line.replace(/#.*$/, '').trim()).find(Boolean);

async function* walk(root, dir = '', state = { count: 0 }) {
	let entries;
	try {
		entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const rel = dir ? `${dir}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) yield* walk(root, rel, state);
		} else if (entry.isFile()) {
			if (++state.count > MAX_FILES) return;
			yield rel;
		}
	}
}

function cdkRuntime(family, suffix = '') {
	const lower = family.toLowerCase();
	if (lower === 'provided') return suffix ? `provided.${suffix.toLowerCase()}` : 'provided';
	if (lower === 'nodejs') return `nodejs${suffix.replace(/_X$/, '.x').replace(/_/g, '.').toLowerCase()}`;
	if (lower === 'python' || lower === 'ruby') return `${lower}${suffix.replace(/_/g, '.')}`;
	return `${lower}${suffix.replace(/_/g, '.').toLowerCase()}`;
}

function parseImage(ref) {
	const at = ref.indexOf('@');
	if (at > -1) return { name: ref.slice(0, at), version: ref.slice(at + 1) };
	const colon = ref.lastIndexOf(':');
	if (colon > ref.lastIndexOf('/')) return { name: ref.slice(0, colon), version: ref.slice(colon + 1) };
	return { name: ref, version: 'latest' };
}

function dockerfileImages(text) {
	const args = {};
	const stages = new Set();
	const images = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		const arg = line.match(/^ARG\s+(\w+)=(\S+)/i);
		if (arg) args[arg[1]] = unquote(arg[2]);
		const from = line.match(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i);
		if (!from) continue;
		const ref = from[1].replace(/\$\{?(\w+)(?::-([^}]*))?\}?/g, (_, name, fallback) => args[name] ?? fallback ?? `\${${name}}`);
		if (from[2]) stages.add(from[2].toLowerCase());
		if (ref.toLowerCase() === 'scratch' || stages.has(ref.toLowerCase())) continue;
		images.push(parseImage(ref));
	}
	return images;
}

function terraformProviders(text) {
	const providers = [];
	for (const block of text.matchAll(/\b[\w-]+\s*=\s*\{([^{}]*)\}/g)) {
		const source = block[1].match(/\bsource\s*=\s*"([^"]+)"/)?.[1];
		const version = block[1].match(/\bversion\s*=\s*"([^"]+)"/)?.[1];
		if (source && version) providers.push({ name: source, version });
	}
	return providers;
}

/** Returns { type, name, version } findings for a single file. */
export function extractFromFile(relPath, text) {
	const base = path.posix.basename(relPath);
	const lowerBase = base.toLowerCase();
	const ext = path.posix.extname(lowerBase);
	const found = [];
	const add = (type, name, version) => {
		const value = String(version ?? '').trim();
		if (value && !value.includes('${{')) found.push({ type, name, version: value });
	};

	if (VERSION_FILES[base]) {
		add('runtime', VERSION_FILES[base], firstLine(text)?.replace(/^v(?=\d)/, ''));
	}

	if (base === '.tool-versions') {
		for (const line of text.split(/\r?\n/)) {
			const [tool, version] = line.replace(/#.*$/, '').trim().split(/\s+/);
			if (tool && version) add('runtime', TOOL_ALIASES[tool] ?? tool, version);
		}
	}

	if (base === 'package.json') {
		try {
			const pkg = JSON.parse(text);
			add('runtime', 'node', pkg.engines?.node);
			add('tooling', 'npm', pkg.engines?.npm);
			const [manager, managerVersion] = String(pkg.packageManager ?? '').split('@');
			if (manager) add('tooling', manager, managerVersion?.split('+')[0]);
		} catch {
			// Ignore invalid package.json files
		}
	}

	if (lowerBase === 'dockerfile' || lowerBase.startsWith('dockerfile.') || ext === '.dockerfile' || lowerBase.endsWith('.containerfile') || lowerBase === 'containerfile') {
		dockerfileImages(text).forEach((image) => add('container', image.name, image.version));
	}

	if (/^(docker-)?compose([.-][\w.-]+)?\.ya?ml$/.test(lowerBase)) {
		for (const match of text.matchAll(/^\s*image:\s*["']?([^"'\s#]+)/gm)) {
			if (!match[1].includes('${')) {
				const image = parseImage(match[1]);
				add('container', image.name, image.version);
			}
		}
	}

	if (['.yml', '.yaml', '.json', '.tf', '.hcl'].includes(ext) && !lowerBase.endsWith('-lock.json') && !relPath.startsWith('.github/')) {
		for (const match of text.matchAll(LAMBDA_RUNTIME)) add('lambda', 'aws-lambda', match[1].toLowerCase());
	}

	if (['.ts', '.js', '.mjs', '.cjs', '.py'].includes(ext) && !lowerBase.endsWith('.min.js')) {
		for (const match of text.matchAll(CDK_RUNTIME)) add('lambda', 'aws-lambda', cdkRuntime(match[1], match[2]));
	}

	if (ext === '.tf') {
		for (const match of text.matchAll(/\brequired_version\s*=\s*"([^"]+)"/g)) add('tooling', 'terraform', match[1]);
		terraformProviders(text).forEach((provider) => add('terraform-provider', provider.name, provider.version));
	}

	if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(relPath)) {
		for (const match of text.matchAll(CI_VERSION)) {
			const value = unquote(match[2].replace(/#.*$/, ''));
			value
				.replace(/^\[|\]$/g, '')
				.split(',')
				.map(unquote)
				.forEach((version) => add('ci', match[1].toLowerCase(), version));
		}
	}

	if (base === 'go.mod') {
		add('runtime', 'go', text.match(/^go\s+(\S+)/m)?.[1]);
		add('tooling', 'go-toolchain', text.match(/^toolchain\s+go(\S+)/m)?.[1]);
	}

	if (base === 'pom.xml') {
		const version = text.match(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.source)>\s*([^<\s]+)\s*</)?.[1];
		add('runtime', 'java', version);
	}

	if (base === 'build.gradle' || base === 'build.gradle.kts') {
		const version = text.match(/JavaLanguageVersion\.of\(\s*(\d+)\s*\)/)?.[1] ?? text.match(/sourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?["']?([\d._]+)/)?.[1];
		add('runtime', 'java', version?.replace(/_/g, '.'));
	}

	if (['.csproj', '.fsproj', '.vbproj'].includes(ext)) {
		const frameworks = text.match(/<TargetFrameworks?>\s*([^<]+?)\s*</)?.[1];
		frameworks?.split(';').forEach((framework) => add('runtime', 'dotnet', framework));
	}

	if (base === 'global.json') {
		try {
			add('tooling', 'dotnet-sdk', JSON.parse(text).sdk?.version);
		} catch {
			// Ignore invalid global.json files
		}
	}

	if (base === 'pyproject.toml') add('runtime', 'python', text.match(/^\s*requires-python\s*=\s*["']([^"']+)["']/m)?.[1]);
	if (base === 'Pipfile') add('runtime', 'python', text.match(/^\s*python_version\s*=\s*["']([^"']+)["']/m)?.[1]);

	if (base === 'composer.json') {
		try {
			add('runtime', 'php', JSON.parse(text).require?.php);
		} catch {
			// Ignore invalid composer.json files
		}
	}

	if (base === 'Gemfile') add('runtime', 'ruby', text.match(/^\s*ruby\s+["']([^"']+)["']/m)?.[1]);

	return found;
}

/** Walks a checked-out repository and returns de-duplicated runtime/technology findings with file paths. */
export async function extractRuntimes(root) {
	const findings = new Map();
	for await (const rel of walk(root)) {
		let text;
		try {
			const stat = await fs.stat(path.join(root, rel));
			if (stat.size > MAX_FILE_BYTES) continue;
			text = await fs.readFile(path.join(root, rel), 'utf8');
		} catch {
			continue;
		}
		for (const finding of extractFromFile(rel, text)) {
			const key = `${finding.type}\u0000${finding.name}\u0000${finding.version}`;
			const existing = findings.get(key) ?? { ...finding, paths: [] };
			if (!existing.paths.includes(rel)) existing.paths.push(rel);
			findings.set(key, existing);
		}
	}
	return [...findings.values()].sort((a, b) => `${a.type}${a.name}${a.version}`.localeCompare(`${b.type}${b.name}${b.version}`));
}
