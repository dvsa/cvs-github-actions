import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { groupRuntimes, indexAdvisories } from './inventory.mjs';
import { SEVERITIES } from './grype.mjs';
import { compareVersionStrings } from './version-range.mjs';

const readSibling = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');
const versionRangeSource = readSibling('./version-range.mjs').replace(/^export /gm, '');
const STYLES = readSibling('./report.css');
const SCRIPT = readSibling('./report.client.js');

const escapeHtml = (value) =>
	String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const stripOperator = (version) => version.replace(/^(latest:)?[\s^~<>=v]*/, '');

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const sevBadge = (severity) => `<span class="sev s-${escapeHtml(severity.toLowerCase())}">${escapeHtml(severity)}</span>`;
const KEV_BADGE = '<span class="kev" title="Listed in the CISA Known Exploited Vulnerabilities catalogue">Known exploited</span>';
const vulnHref = (id) => `#vuln=${encodeURIComponent(id)}`;
const repoHref = (repo) => `#repo=${encodeURIComponent(repo.name)}`;
const MAIN_SEVERITIES = SEVERITIES.slice(0, 4);

const fixVersions = (affected) => {
	const fixes = [...new Set(affected.flatMap((entry) => entry.fixVersions))];
	return fixes.length ? fixes.map((fix) => `<span class="fix">${escapeHtml(fix)}</span>`).join(' ') : '<span class="muted">No fix yet</span>';
};
const packageLabels = (affected, max = 3) => {
	const labels = [...new Set(affected.map((entry) => `${entry.name}@${entry.version}`))];
	return labels.slice(0, max).map((label) => `<code>${escapeHtml(label)}</code>`).join(' ') + (labels.length > max ? ` <span class="muted">+${labels.length - max}</span>` : '');
};

const TYPE_LABELS = {
	runtime: 'Runtimes',
	lambda: 'AWS Lambda runtimes',
	tooling: 'Tooling',
	container: 'Container images',
	'terraform-provider': 'Terraform providers',
	ci: 'CI tool versions',
};
const TYPE_ORDER = Object.keys(TYPE_LABELS);

/** Short display name: drops the owner when every repository shares it. */
function shortNamer(repos) {
	const owners = new Set(repos.map((repo) => repo.name.split('/')[0]));
	return owners.size === 1 ? (name) => name.split('/').slice(1).join('/') : (name) => name;
}

function repoChip(repo, short, paths = []) {
	const title = [repo.name, ...paths].join('\n');
	const label = escapeHtml(short(repo.name));
	return repo.url
		? `<a class="chip" href="${escapeHtml(repo.url)}" title="${escapeHtml(title)}">${label}</a>`
		: `<span class="chip" title="${escapeHtml(title)}">${label}</span>`;
}

function overview(inventory, short, vulnerabilities) {
	const cards = new Map();
	for (const group of groupRuntimes(inventory, ['runtime', 'lambda', 'tooling'])) {
		const key = group.type === 'lambda' ? 'AWS Lambda' : group.name;
		const card = cards.get(key) ?? new Map();
		const version = card.get(group.version) ?? new Map();
		group.repos.forEach((repo) => version.set(repo.name, repo));
		card.set(group.version, version);
		cards.set(key, card);
	}
	const runtimeCards = [...cards.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([name, versions]) => {
			const repoCount = new Set([...versions.values()].flatMap((repos) => [...repos.keys()])).size;
			const rows = [...versions.entries()]
				.sort((a, b) => compareVersionStrings(stripOperator(a[0]), stripOperator(b[0])) || a[0].localeCompare(b[0]))
				.map(
					([version, repos]) =>
						`<li><span class="ver">${escapeHtml(version)}</span><span class="bar"><span style="width:${Math.max(6, Math.round((repos.size / repoCount) * 100))}%"></span></span><span class="n" title="${escapeHtml([...repos.keys()].map(short).join('\n'))}">${repos.size}</span></li>`,
				)
				.join('');
			return `<div class="card glance"><div class="glance-head"><h3>${escapeHtml(name)}</h3><span class="pill ${versions.size > 2 ? 'warn' : ''}">${plural(versions.size, 'version')}</span></div><ul>${rows}</ul></div>`;
		})
		.join('');

	const fragmented = inventory.packages
		.map((pkg) => ({ pkg, versions: Object.keys(pkg.versions), repos: new Set(Object.values(pkg.versions).flatMap((occurrences) => occurrences.map(([repo]) => repo))) }))
		.filter((entry) => entry.versions.length > 1)
		.sort((a, b) => b.versions.length - a.versions.length || b.repos.size - a.repos.size)
		.slice(0, 12)
		.map(
			({ pkg, versions, repos }) =>
				`<tr><td><a class="pkg" href="#packages" data-search="${escapeHtml(pkg.name)}"><code>${escapeHtml(pkg.name)}</code></a></td><td><span class="badge" data-type="${escapeHtml(pkg.type)}">${escapeHtml(pkg.type)}</span></td><td class="num">${versions.length}</td><td class="num">${repos.size}</td><td class="vers">${versions
					.slice(0, 6)
					.map((version) => `<code>${escapeHtml(version)}</code>`)
					.join(' ')}${versions.length > 6 ? ` <span class="muted">+${versions.length - 6}</span>` : ''}</td></tr>`,
		)
		.join('');

	return `
<section id="overview">
<h2>At a glance</h2>
${dependabotCallout(inventory, short)}
${vulnerabilities}
${runtimeCards ? `<div class="grid">${runtimeCards}</div>` : '<p class="muted">No runtimes detected.</p>'}
${fragmented ? `<div class="card"><h3>Packages running in the most versions</h3><p class="muted">Version drift makes patching slower – these are the packages to standardise first.</p><div class="table-wrap"><table><thead><tr><th>Package</th><th>Type</th><th class="num">Versions</th><th class="num">Repos</th><th>In use</th></tr></thead><tbody>${fragmented}</tbody></table></div></div>` : ''}
</section>`;
}

/** "Fix first" list and per-repository severity bars for the overview. */
function vulnerabilityOverview(inventory, advisories, short) {
	const fixFirst = [...advisories]
		.sort((a, b) => Number(Boolean(b.advisory.kev)) - Number(Boolean(a.advisory.kev)) || (b.advisory.risk ?? 0) - (a.advisory.risk ?? 0))
		.slice(0, 10)
		.map(
			({ advisory, affected, repos }) =>
				`<tr class="clickable" data-vuln="${escapeHtml(advisory.id)}"><td>${sevBadge(advisory.severity)}</td><td class="nowrap"><a href="${escapeHtml(vulnHref(advisory.id))}"><strong>${escapeHtml(advisory.id)}</strong></a>${advisory.kev ? `<div>${KEV_BADGE}</div>` : ''}</td><td>${packageLabels(affected, 2)} → ${fixVersions(affected)}<div class="summary">${escapeHtml(advisory.title ?? '')}</div></td><td class="num">${repos.size}</td></tr>`,
		)
		.join('');
	const exposed = inventory.repos
		.filter((repo) => repo.vulnerabilities?.counts.total)
		.sort((a, b) => MAIN_SEVERITIES.reduce((result, severity) => result || b.vulnerabilities.counts[severity] - a.vulnerabilities.counts[severity], 0));
	const max = Math.max(1, ...exposed.map((repo) => repo.vulnerabilities.counts.total));
	const bars = exposed
		.map((repo) => {
			const counts = repo.vulnerabilities.counts;
			const segments = SEVERITIES.filter((severity) => counts[severity])
				.map((severity) => `<span class="s-${severity.toLowerCase()}" style="width:${((counts[severity] / max) * 100).toFixed(2)}%" title="${counts[severity]} ${severity}"></span>`)
				.join('');
			return `<li><a href="${escapeHtml(repoHref(repo))}"><span class="name">${escapeHtml(short(repo.name))}</span><span class="sevbar">${segments}</span><span class="muted">${counts.Critical ? `<strong>${counts.Critical}C</strong> · ` : ''}${counts.total}</span></a></li>`;
		})
		.join('');
	const legend = MAIN_SEVERITIES.map((severity) => `<span><i class="s-${severity.toLowerCase()}"></i>${severity}</span>`).join('');
	return `<div class="vuln-glance">
<div class="card"><h3>Fix first</h3><p class="muted">Known-exploited first, then grype’s risk score (exploit likelihood × severity). Click for details.</p>${
		fixFirst ? `<div class="table-wrap"><table><thead><tr><th>Severity</th><th>Advisory</th><th>Package → fix</th><th class="num">Repos</th></tr></thead><tbody>${fixFirst}</tbody></table></div>` : '<p>No known vulnerabilities. 🎉</p>'
	}</div>
<div class="card"><h3>Most exposed repositories</h3><p class="muted">Unique advisories per repository. Click a repository to drill in.</p>${bars ? `<ul class="exposed">${bars}</ul><div class="legend">${legend}</div>` : '<p>No known vulnerabilities. 🎉</p>'}</div>
</div>`;
}

/** Explains where direct/transitive labels are missing, grouped by reason (alerts disabled, token lacks access, ...). */
const dependabotStatus = (repo) =>
	repo.dependabot ? (repo.dependabot.status ?? (repo.dependabot.scanned ? 'enabled' : /disabled/i.test(repo.dependabot.error ?? '') ? 'disabled' : 'error')) : null;

const DEPENDABOT_PILLS = {
	enabled: ['ok', 'On', 'Dependabot alerts are enabled'],
	disabled: ['bad', 'Disabled', "Dependabot alerts are disabled – GitHub won't warn about vulnerable dependencies"],
};

function dependabotPill(repo) {
	const status = dependabotStatus(repo);
	const [tone, label, title] = DEPENDABOT_PILLS[status] ?? ['unknown', 'Unknown', repo.dependabot?.error ?? 'Not checked'];
	const pill = `<span class="status ${tone}" title="${escapeHtml(title)}">${label}</span>`;
	return status === 'enabled' || !repo.url ? pill : `<a href="${escapeHtml(`${repo.url}/settings/security_analysis`)}" title="${escapeHtml(title)}">${pill}</a>`;
}

/** Overview callout for repositories whose Dependabot alerts are off – a gap people may not know they have. */
function dependabotCallout(inventory, short) {
	const disabled = inventory.repos.filter((repo) => dependabotStatus(repo) === 'disabled');
	if (!disabled.length) return '';
	const chips = disabled
		.map((repo) =>
			repo.url
				? `<a class="chip" href="${escapeHtml(`${repo.url}/settings/security_analysis`)}" title="Open ${escapeHtml(repo.name)} security settings">${escapeHtml(short(repo.name))}</a>`
				: `<span class="chip">${escapeHtml(short(repo.name))}</span>`,
		)
		.join(' ');
	return `<div class="banner warn dependabot-off"><strong>⚠️ Dependabot alerts disabled on ${disabled.length} of ${inventory.repos.length} ${inventory.repos.length === 1 ? 'repository' : 'repositories'}</strong><div class="muted">GitHub won't warn anyone when a dependency in these becomes vulnerable. Enable them under Settings → Code security (or org-wide in the organisation's Code security configuration).</div><div class="chips">${chips}</div></div>`;
}

function dependabotNotice(inventory, short, dependabotAny) {
	const missing = inventory.repos.filter((repo) => repo.dependabot && !repo.dependabot.scanned);
	if (!inventory.repos.some((repo) => repo.dependabot)) return '';
	if (!dependabotAny) {
		const reasons = [...new Set(missing.map((repo) => repo.dependabot.error).filter(Boolean))];
		return ` Direct/transitive labels are unavailable – no Dependabot alerts could be read${reasons.length === 1 ? ` (${escapeHtml(reasons[0].replace(/ for this repository$/, ''))})` : ''}.`;
	}
	if (!missing.length) return ' Direct/transitive comes from Dependabot alerts.';
	const groups = new Map();
	missing.forEach((repo) => {
		const reason = (repo.dependabot.error ?? 'Dependabot alerts are not available').replace(/ for this repository$/, '');
		groups.set(reason, [...(groups.get(reason) ?? []), short(repo.name)]);
	});
	return ` Direct/transitive comes from Dependabot alerts and is <strong>unknown</strong> where they couldn't be read – ${[...groups]
		.map(([reason, names]) => `${escapeHtml(reason)}: ${escapeHtml(names.join(', '))}`)
		.join('; ')}.`;
}

function vulnerabilitySection(inventory, advisories, short) {
	const db = inventory.vulnerabilityDb ? new Date(inventory.vulnerabilityDb).toLocaleDateString('en-GB', { dateStyle: 'long', timeZone: 'UTC' }) : null;
	const notScanned = inventory.repos.filter((repo) => !repo.vulnerabilities?.scanned);
	const dependabotAny = inventory.repos.some((repo) => repo.dependabot?.scanned);
	const dependabotNote = dependabotNotice(inventory, short, dependabotAny);
	const printable = advisories
		.filter(({ advisory }) => advisory.kev || ['Critical', 'High'].includes(advisory.severity))
		.map(
			({ advisory, affected, repos }) =>
				`<tr><td>${sevBadge(advisory.severity)}</td><td><strong>${escapeHtml(advisory.id)}</strong>${advisory.kev ? `<div>${KEV_BADGE}</div>` : ''}${advisory.aliases.length ? `<div class="muted mono">${escapeHtml(advisory.aliases.join(', '))}</div>` : ''}</td><td>${packageLabels(affected, 4)}</td><td>${fixVersions(affected)}</td><td class="repo-list">${escapeHtml([...repos].map((repo) => short(inventory.repos[repo].name)).sort().join(', '))}</td></tr>`,
		)
		.join('');
	return `
<section id="vulnerabilities">
<h2>Vulnerabilities</h2>
<p class="muted db-note">Matched by <a href="https://github.com/anchore/grype">grype</a> against GitHub Security Advisories, NVD, CISA KEV and EPSS${db ? ` · database built ${escapeHtml(db)}` : ''}.${notScanned.length ? ` <strong>Not scanned:</strong> ${notScanned.map((repo) => escapeHtml(short(repo.name))).join(', ')}.` : ''}${dependabotNote}</p>
<div class="no-print">
<div class="card">
<div class="vfilters filters">
<label>Search<input id="vq" type="search" placeholder="CVE, GHSA, package, package@version or keyword" autocomplete="off"></label>
<label>Repository<select id="vrepo"><option value="">All repositories</option></select></label>
<label>Found in<select id="vloc"><option value="">Anywhere</option></select></label>
${
	dependabotAny
		? `<label>Dependency<select id="vdep"><option value="">Any</option><option value="direct">Direct</option><option value="transitive">Transitive</option><option value="unknown">Unknown</option></select></label>
<label>Scope<select id="vscope"><option value="">Any</option><option value="runtime">Runtime</option><option value="development">Development</option></select></label>
`
		: ''
}<label>Fix<select id="vfix"><option value="">Any</option><option value="fixable">Fix available</option><option value="unfixable">No fix yet</option></select></label>
<label>Sort by<select id="vsort"><option value="priority">Priority</option><option value="risk">Risk score</option><option value="epss">Exploit likelihood (EPSS)</option><option value="cvss">CVSS</option><option value="repos">Repositories affected</option></select></label>
</div>
<div class="vbar"><div class="sev-toggles" id="vsev"></div><label class="check"><input id="vkev" type="checkbox"> Known exploited only</label><div class="actions"><button type="button" class="btn" id="vreset">Reset</button><button type="button" class="btn" id="vcsv">Export CSV</button></div></div>
</div>
<p id="vcount" class="result-count"></p>
<div class="card"><div class="table-wrap"><table><thead><tr><th>Severity</th><th style="width:44%">Advisory</th><th>Package</th><th>Fixed in</th><th class="num" title="Probability of exploitation in the next 30 days">EPSS</th><th class="num">Repos</th></tr></thead><tbody id="vresults"></tbody></table></div></div>
</div>
<div class="print-only card"><h3>Known exploited, critical and high</h3>${
		printable ? `<div class="table-wrap"><table><thead><tr><th style="width:8%">Severity</th><th style="width:19%">Advisory</th><th style="width:22%">Package</th><th style="width:9%">Fixed in</th><th style="width:42%">Repositories</th></tr></thead><tbody>${printable}</tbody></table></div>` : '<p>None found.</p>'
	}</div>
</section>`;
}

function severityPills(repo) {
	const vulnerabilities = repo.vulnerabilities;
	if (!vulnerabilities?.scanned) return `<span class="muted" title="${escapeHtml(vulnerabilities?.error ?? '')}">Not scanned</span>`;
	if (!vulnerabilities.counts.total) return '<span class="status ok">None found</span>';
	const pills = MAIN_SEVERITIES.filter((severity) => vulnerabilities.counts[severity])
		.map((severity) => `<span class="sev s-${severity.toLowerCase()}" title="${vulnerabilities.counts[severity]} ${severity}">${vulnerabilities.counts[severity]}</span>`)
		.join('');
	return `<a class="sev-pills" href="${escapeHtml(repoHref(repo))}" title="Show vulnerabilities">${pills}${vulnerabilities.counts.kev ? ' <span class="kev">KEV</span>' : ''}</a>`;
}

function runtimeSections(inventory, short) {
	const groups = groupRuntimes(inventory);
	const types = [...new Set(groups.map((group) => group.type))].sort((a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b));
	return types
		.map((type) => {
			const rows = groups
				.filter((group) => group.type === type)
				.map(
					(group) =>
						`<tr><td><code>${escapeHtml(group.name)}</code></td><td><span class="ver-pill">${escapeHtml(group.version)}</span></td><td><div class="chips">${group.repos.map((repo) => repoChip(repo, short, repo.paths)).join('')}</div><div class="paths">${escapeHtml([...new Set(group.repos.flatMap((repo) => repo.paths))].slice(0, 4).join(' · '))}</div></td></tr>`,
				)
				.join('');
			return `<div class="card"><h3>${escapeHtml(TYPE_LABELS[type] ?? type)}</h3><div class="table-wrap"><table><thead><tr><th style="width:22%">Name</th><th style="width:16%">Version</th><th>Repositories</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
		})
		.join('');
}

function repoTable(inventory, short, hasVulns) {
	const maxPackages = Math.max(1, ...inventory.repos.map((repo) => repo.packageCount));
	const hasDependabot = inventory.repos.some((repo) => repo.dependabot);
	const rows = inventory.repos
		.map((repo) => {
			const runtimes = repo.runtimes
				.filter((runtime) => ['runtime', 'lambda'].includes(runtime.type))
				.map((runtime) => `<span class="ver-pill">${escapeHtml(runtime.name === 'aws-lambda' ? `λ ${runtime.version}` : `${runtime.name} ${runtime.version}`)}</span>`)
				.join(' ');
			const languages = repo.languages
				.slice(0, 3)
				.map((language) => `<span class="lang">${escapeHtml(language)}</span>`)
				.join('');
			const status = repo.error
				? `<span class="status bad" title="${escapeHtml(repo.error)}">Failed</span><div class="error">${escapeHtml(repo.error)}</div>`
				: '<span class="status ok">Scanned</span>';
			const dependabot = hasDependabot ? `<td>${dependabotPill(repo)}</td>` : '';
			return `<tr><td>${repo.url ? `<a class="repo" href="${escapeHtml(repo.url)}">${escapeHtml(short(repo.name))}</a>` : escapeHtml(short(repo.name))}${repo.commit ? `<div class="muted mono">${escapeHtml(repo.defaultBranch ?? '')} @ ${escapeHtml(repo.commit.slice(0, 7))}</div>` : ''}</td><td>${languages}</td><td class="runtimes">${runtimes || '<span class="muted">—</span>'}</td><td class="num"><div class="count">${repo.packageCount}<span class="bar"><span style="width:${Math.round((repo.packageCount / maxPackages) * 100)}%"></span></span></div></td>${hasVulns ? `<td>${severityPills(repo)}</td>` : ''}${dependabot}<td class="nowrap">${repo.pushedAt ? escapeHtml(repo.pushedAt.slice(0, 10)) : '—'}</td><td>${status}</td></tr>`;
		})
		.join('');
	return `<div class="card"><div class="table-wrap"><table><thead><tr><th>Repository</th><th>Languages</th><th>Runtimes</th><th class="num">Packages</th>${hasVulns ? '<th>Vulnerabilities</th>' : ''}${hasDependabot ? '<th>Dependabot</th>' : ''}<th>Last push</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

/** Renders a self-contained HTML report: overview, vulnerability explorer with drill-down, package search and printable runtime/repository tables. */
export function renderHtmlReport(inventory, { title = 'Dependency inventory' } = {}) {
	const short = shortNamer(inventory.repos);
	const failed = inventory.repos.filter((repo) => repo.error).length;
	const versions = inventory.packages.reduce((total, pkg) => total + Object.keys(pkg.versions).length, 0);
	const runtimeCount = new Set(inventory.repos.flatMap((repo) => repo.runtimes.map((runtime) => `${runtime.type}:${runtime.name}:${runtime.version}`))).size;
	const hasVulns = inventory.repos.some((repo) => repo.vulnerabilities?.scanned);
	const advisories = hasVulns ? indexAdvisories(inventory) : [];
	const severityTotals = Object.fromEntries(SEVERITIES.map((severity) => [severity, advisories.filter(({ advisory }) => advisory.severity === severity).length]));
	const kevCount = advisories.filter(({ advisory }) => advisory.kev).length;
	const severityBar = SEVERITIES.filter((severity) => severityTotals[severity])
		.map((severity) => `<span class="s-${severity.toLowerCase()}" style="width:${((severityTotals[severity] / advisories.length) * 100).toFixed(2)}%"></span>`)
		.join('');
	const embedded = JSON.stringify(inventory).replace(/</g, '\\u003c');
	const generated = new Date(inventory.generatedAt).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<header class="hero"><div class="wrap">
<h1>${escapeHtml(title)}</h1>
<p>Generated ${escapeHtml(generated)} UTC${inventory.vulnerabilityDb ? ` · vulnerability data as of ${escapeHtml(inventory.vulnerabilityDb.slice(0, 10))}` : ''}${inventory.source?.runUrl ? ` · <a href="${escapeHtml(inventory.source.runUrl)}">workflow run</a>` : ''}</p>
</div></header>

<div class="wrap">
<div class="stats${hasVulns ? ' stats-4' : ''}">
<div class="stat"><strong>${inventory.repos.length}</strong><span>repositories</span></div>
<div class="stat"><strong>${inventory.packages.length.toLocaleString('en-GB')}</strong><span>packages · ${versions.toLocaleString('en-GB')} versions</span></div>
<div class="stat"><strong>${runtimeCount}</strong><span>runtimes &amp; technologies</span></div>
<div class="stat ${failed ? 'bad' : 'ok'}"><strong>${failed}</strong><span>failed scans</span></div>
${
	hasVulns
		? `<a class="stat" href="#vulnerabilities" data-vfilter="all"><strong>${advisories.length}</strong><span>vulnerabilities</span><div class="sevbar">${severityBar}</div></a>
<a class="stat ${severityTotals.Critical ? 'bad' : 'ok'}" href="#vulnerabilities" data-vfilter="sev:Critical"><strong>${severityTotals.Critical}</strong><span>critical</span></a>
<a class="stat ${severityTotals.High ? 'warn' : 'ok'}" href="#vulnerabilities" data-vfilter="sev:High"><strong>${severityTotals.High}</strong><span>high</span></a>
<a class="stat ${kevCount ? 'bad' : 'ok'}" href="#vulnerabilities" data-vfilter="kev"><strong>${kevCount}</strong><span>known exploited</span></a>
`
		: ''
}</div>
</div>

<nav class="tabs"><div class="wrap">
<a href="#overview">At a glance</a>${hasVulns ? '<a href="#vulnerabilities">Vulnerabilities</a>' : ''}<a href="#packages">Package search</a><a href="#runtimes">Runtimes &amp; technologies</a><a href="#repositories">Repositories</a>
</div></nav>

<main class="wrap">
${overview(inventory, short, hasVulns ? vulnerabilityOverview(inventory, advisories, short) : '')}
${hasVulns ? vulnerabilitySection(inventory, advisories, short) : ''}

<section id="packages" class="no-print">
<h2>Package search</h2>
<div class="card">
<div class="filters">
<label>Package<input id="q" type="search" placeholder="e.g. axios" autocomplete="off"></label>
<label>Version range<input id="v" type="search" placeholder="e.g. <1.8.2, ^4.17, 18.x" autocomplete="off"></label>
<label>Type<select id="type"><option value="">All types</option></select></label>
<label>Repository<input id="repo" type="search" placeholder="e.g. defects" autocomplete="off"></label>
</div>
${hasVulns ? '<label class="check" style="margin-top:0.75rem"><input id="vulnerable" type="checkbox"> Only versions with known vulnerabilities</label>' : ''}
<div class="examples"><span class="muted">Try:</span>
<button data-q="axios" data-v="<1.8.2">axios &lt;1.8.2</button>
<button data-q="lodash" data-v="<4.17.21">lodash &lt;4.17.21</button>
<button data-q="jsonwebtoken" data-v="<9">jsonwebtoken &lt;9</button>
<button data-q="actions/checkout" data-v="">actions/checkout</button>
</div>
</div>
<p id="count" class="result-count"></p>
<div class="card"><div class="table-wrap"><table><thead><tr><th>Package</th><th>Type</th><th>Version</th>${hasVulns ? '<th>Vulns</th>' : ''}<th>Repositories</th></tr></thead><tbody id="results"></tbody></table></div></div>
</section>

<section id="runtimes">
<h2>Runtimes &amp; technologies</h2>
${runtimeSections(inventory, short)}
</section>

<section id="repositories">
<h2>Repositories</h2>
${repoTable(inventory, short, hasVulns)}
</section>

<footer>Package versions come from lockfiles where present (otherwise the declared range). Hover a repository for the files a version was found in.${hasVulns ? ' Vulnerability matches are based on package versions, not on whether the vulnerable code is reachable – use the “Found in” location and the advisory details to judge real exposure.' : ''}</footer>
</main>
${
	hasVulns
		? `<dialog id="drawer" class="drawer" aria-label="Details"><div class="drawer-head"><button type="button" class="btn" id="drawer-back" hidden>← Back</button><span></span><div><button type="button" class="btn" id="drawer-copy">Copy link</button><button type="button" class="btn" id="drawer-close" aria-label="Close">✕</button></div></div><div id="drawer-body" class="drawer-body"></div></dialog>`
		: ''
}

<script type="application/json" id="inventory-data">${embedded}</script>
<script>${versionRangeSource}
${SCRIPT}</script>
</body>
</html>
`;
}
