import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { groupRuntimes } from './inventory.mjs';
import { compareVersionStrings } from './version-range.mjs';

const versionRangeSource = readFileSync(fileURLToPath(new URL('./version-range.mjs', import.meta.url)), 'utf8').replace(/^export /gm, '');

const escapeHtml = (value) =>
	String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const stripOperator = (version) => version.replace(/^(latest:)?[\s^~<>=v]*/, '');

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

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

function overview(inventory, short) {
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
${runtimeCards ? `<div class="grid">${runtimeCards}</div>` : '<p class="muted">No runtimes detected.</p>'}
${fragmented ? `<div class="card"><h3>Packages running in the most versions</h3><p class="muted">Version drift makes patching slower – these are the packages to standardise first.</p><div class="table-wrap"><table><thead><tr><th>Package</th><th>Type</th><th class="num">Versions</th><th class="num">Repos</th><th>In use</th></tr></thead><tbody>${fragmented}</tbody></table></div></div>` : ''}
</section>`;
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

function repoTable(inventory, short) {
	const maxPackages = Math.max(1, ...inventory.repos.map((repo) => repo.packageCount));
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
			return `<tr><td>${repo.url ? `<a class="repo" href="${escapeHtml(repo.url)}">${escapeHtml(short(repo.name))}</a>` : escapeHtml(short(repo.name))}${repo.commit ? `<div class="muted mono">${escapeHtml(repo.defaultBranch ?? '')} @ ${escapeHtml(repo.commit.slice(0, 7))}</div>` : ''}</td><td>${languages}</td><td class="runtimes">${runtimes || '<span class="muted">—</span>'}</td><td class="num"><div class="count">${repo.packageCount}<span class="bar"><span style="width:${Math.round((repo.packageCount / maxPackages) * 100)}%"></span></span></div></td><td class="nowrap">${repo.pushedAt ? escapeHtml(repo.pushedAt.slice(0, 10)) : '—'}</td><td>${status}</td></tr>`;
		})
		.join('');
	return `<div class="card"><div class="table-wrap"><table><thead><tr><th>Repository</th><th>Languages</th><th>Runtimes</th><th class="num">Packages</th><th>Last push</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

const STYLES = `
:root { color-scheme: light dark;
  --bg: #f4f6f9; --card: #fff; --text: #17202b; --muted: #5d6877; --border: #e2e6ec; --row: #f8f9fb;
  --accent: #2357d6; --accent-soft: #e9efff; --ok: #19794a; --ok-soft: #e3f4ea; --bad: #c22a1f; --bad-soft: #fdeceb;
  --warn: #a35a00; --warn-soft: #fff2dc; --code: #eef1f5; --hero-a: #0d1b3e; --hero-b: #23408e; }
@media (prefers-color-scheme: dark) { :root {
  --bg: #0d1117; --card: #161b22; --text: #e6edf3; --muted: #8b949e; --border: #2a313b; --row: #1b2129;
  --accent: #6ea8ff; --accent-soft: #1c2a44; --ok: #4ec27f; --ok-soft: #12301f; --bad: #ff7b72; --bad-soft: #3a1714;
  --warn: #f0b35a; --warn-soft: #3a2a10; --code: #222a35; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 Inter, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
code, .mono, .ver, .ver-pill { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82em; }
code { background: var(--code); padding: 0.1em 0.4em; border-radius: 4px; white-space: nowrap; }
.wrap { max-width: 1280px; margin: 0 auto; padding: 0 1.5rem; }
header.hero { background: linear-gradient(135deg, var(--hero-a), var(--hero-b)); color: #fff; padding: 2.25rem 0 4.5rem; }
header.hero h1 { margin: 0; font-size: 2rem; letter-spacing: -0.02em; }
header.hero p { margin: 0.35rem 0 0; opacity: 0.8; } header.hero a { color: #fff; text-decoration: underline; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 1rem; margin-top: -3rem; }
.stat { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 1rem 1.25rem; box-shadow: 0 4px 14px rgb(15 23 42 / 0.07); }
.stat strong { display: block; font-size: 1.9rem; line-height: 1.1; letter-spacing: -0.02em; }
.stat span { color: var(--muted); font-size: 0.85rem; }
.stat.bad strong { color: var(--bad); } .stat.ok strong { color: var(--ok); }
nav.tabs { position: sticky; top: 0; z-index: 5; background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); margin-top: 1.5rem; }
nav.tabs .wrap { display: flex; gap: 0.25rem; overflow-x: auto; }
nav.tabs a { color: var(--muted); font-weight: 600; padding: 0.8rem 0.9rem; border-bottom: 2px solid transparent; white-space: nowrap; }
nav.tabs a:hover, nav.tabs a.active { color: var(--text); border-bottom-color: var(--accent); text-decoration: none; }
section { padding-top: 1.75rem; scroll-margin-top: 3rem; }
h2 { font-size: 1.35rem; margin: 0 0 1rem; letter-spacing: -0.01em; }
h3 { font-size: 1rem; margin: 0 0 0.75rem; }
.card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 1.1rem 1.25rem; margin-bottom: 1rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(17rem, 1fr)); gap: 1rem; margin-bottom: 1rem; }
.glance { margin: 0; } .glance-head { display: flex; justify-content: space-between; align-items: baseline; }
.glance ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.4rem; }
.glance li { display: grid; grid-template-columns: minmax(5rem, auto) 1fr 2rem; gap: 0.6rem; align-items: center; }
.glance .n { text-align: right; font-weight: 600; cursor: help; }
.bar { display: block; height: 6px; background: var(--code); border-radius: 99px; overflow: hidden; }
.bar > span { display: block; height: 100%; background: var(--accent); border-radius: 99px; }
.pill { font-size: 0.75rem; font-weight: 600; padding: 0.1rem 0.55rem; border-radius: 99px; background: var(--accent-soft); color: var(--accent); }
.pill.warn { background: var(--warn-soft); color: var(--warn); }
.ver-pill { display: inline-block; padding: 0.05rem 0.5rem; border-radius: 6px; background: var(--accent-soft); color: var(--accent); font-weight: 600; white-space: nowrap; margin: 0.1rem 0; }
.badge { display: inline-block; font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; padding: 0.1rem 0.45rem; border-radius: 4px; background: var(--code); color: var(--muted); white-space: nowrap; }
.badge[data-type="npm"] { background: #fde8e8; color: #b42318; } .badge[data-type="github-action"], .badge[data-type="github-action-workflow"] { background: #e8eaf0; color: #24292f; }
.badge[data-type="python"] { background: #e6f0ff; color: #1f4fa3; } .badge[data-type="java-archive"] { background: #fff1e0; color: #a3530a; }
.badge[data-type="go-module"] { background: #e2f7fb; color: #0a7287; } .badge[data-type="terraform"] { background: #efe9ff; color: #5b3fbf; }
@media (prefers-color-scheme: dark) { .badge[data-type] { filter: brightness(0.85) saturate(1.2); } }
.chips { display: flex; flex-wrap: wrap; gap: 0.3rem; }
.chip { display: inline-block; font-size: 0.8rem; padding: 0.1rem 0.55rem; border-radius: 99px; border: 1px solid var(--border); background: var(--row); color: var(--text); white-space: nowrap; }
a.chip:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.lang { display: inline-block; font-size: 0.78rem; margin: 0 0.3rem 0.2rem 0; color: var(--muted); } .lang::before { content: "●"; margin-right: 0.25rem; color: var(--accent); }
.paths { color: var(--muted); font-size: 0.75rem; margin-top: 0.3rem; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; margin: 0 -1.25rem -1.1rem; }
table { border-collapse: collapse; width: 100%; font-size: 0.875rem; }
th, td { padding: 0.6rem 1.25rem; text-align: left; vertical-align: top; border-top: 1px solid var(--border); }
th { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); background: var(--row); border-top: 0; }
tbody tr:hover { background: var(--row); }
tr { break-inside: avoid; }
.num { text-align: right; } .nowrap { white-space: nowrap; } .vers code { margin: 0 0.15rem 0.2rem 0; display: inline-block; }
.count { display: grid; gap: 0.25rem; justify-items: end; } .count .bar { width: 4.5rem; }
.repo { font-weight: 600; white-space: nowrap; }
.muted { color: var(--muted); font-size: 0.8rem; }
.status { font-size: 0.75rem; font-weight: 700; padding: 0.15rem 0.55rem; border-radius: 99px; white-space: nowrap; }
.status.ok { background: var(--ok-soft); color: var(--ok); } .status.bad { background: var(--bad-soft); color: var(--bad); }
.error { color: var(--bad); font-size: 0.75rem; margin-top: 0.25rem; }
.filters { display: grid; grid-template-columns: 2fr 2fr 1fr 1.5fr; gap: 0.75rem; }
@media (max-width: 800px) { .filters { grid-template-columns: 1fr 1fr; } }
.filters label { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.8rem; font-weight: 600; color: var(--muted); }
.filters input, .filters select { font: inherit; font-size: 0.95rem; color: var(--text); background: var(--bg); padding: 0.55rem 0.7rem; border: 1px solid var(--border); border-radius: 8px; }
.filters input:focus, .filters select:focus { outline: 2px solid var(--accent); outline-offset: -1px; border-color: var(--accent); }
.examples { margin: 0.75rem 0 0; display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; }
.examples button { font: inherit; font-size: 0.78rem; cursor: pointer; border: 1px dashed var(--border); background: transparent; color: var(--accent); border-radius: 99px; padding: 0.15rem 0.6rem; }
.examples button:hover { border-style: solid; border-color: var(--accent); }
.result-count { margin: 0.9rem 0 0.5rem; font-weight: 600; }
.empty { text-align: center; padding: 2rem; color: var(--muted); }
footer { color: var(--muted); font-size: 0.8rem; padding: 2rem 0 3rem; }
@media print {
  :root { --bg: #fff; --card: #fff; --text: #111; --muted: #555; --border: #ccc; --row: #f5f5f5; --code: #f0f0f0; --accent: #1d3f9a; --accent-soft: #eef2fb; }
  .no-print, nav.tabs { display: none !important; }
  body { font-size: 12px; } a { color: inherit; }
  header.hero { padding: 1rem 0 3.5rem; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .card, .stat { box-shadow: none; } .glance, .stat { break-inside: avoid; } h2, h3, thead { break-after: avoid; }
  .grid { grid-template-columns: repeat(4, 1fr); } .table-wrap { overflow: visible; }
  section { padding-top: 1rem; } * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4 landscape; margin: 10mm; }
}
`;

const SCRIPT = `
const data = JSON.parse(document.getElementById('inventory-data').textContent);
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const owners = new Set(data.repos.map((r) => r.name.split('/')[0]));
const short = (name) => owners.size === 1 ? name.split('/').slice(1).join('/') : name;
const types = [...new Set(data.packages.map((p) => p.type))].sort();
$('type').innerHTML += types.map((t) => '<option>' + esc(t) + '</option>').join('');
function render() {
  const needle = $('q').value.trim().toLowerCase();
  const type = $('type').value;
  const repoNeedle = $('repo').value.trim().toLowerCase();
  const matches = compileRange($('v').value);
  const rows = [];
  for (const pkg of data.packages) {
    if (type && pkg.type !== type) continue;
    if (needle && !pkg.name.toLowerCase().includes(needle)) continue;
    for (const [version, occurrences] of Object.entries(pkg.versions)) {
      const filtered = occurrences.filter(([r]) => !repoNeedle || data.repos[r].name.toLowerCase().includes(repoNeedle));
      if (filtered.length && matches(version)) rows.push({ pkg, version, occurrences: filtered });
    }
  }
  const shown = rows.slice(0, 300);
  const repoCount = new Set(rows.flatMap((row) => row.occurrences.map(([r]) => r))).size;
  $('count').textContent = (rows.length > shown.length ? 'Showing ' + shown.length + ' of ' : '') + rows.length + ' match' + (rows.length === 1 ? '' : 'es') + ' across ' + repoCount + ' repositor' + (repoCount === 1 ? 'y' : 'ies');
  $('results').innerHTML = shown.length ? shown.map(({ pkg, version, occurrences }) => '<tr><td><code>' + esc(pkg.name) + '</code></td><td><span class="badge" data-type="' + esc(pkg.type) + '">' + esc(pkg.type) + '</span></td><td><span class="ver-pill">' + esc(version) + '</span></td><td><div class="chips">' +
    occurrences.map(([r, ...p]) => { const repo = data.repos[r]; const title = esc([repo.name, ...p.map((i) => data.paths[i])].join('\\n')); return '<a class="chip" href="' + esc(repo.url || '#') + '" title="' + title + '">' + esc(short(repo.name)) + '</a>'; }).join('') + '</div></td></tr>').join('')
    : '<tr><td colspan="4" class="empty">No packages match – which, during an incident, is good news.</td></tr>';
}
const set = (q, v) => { $('q').value = q; $('v').value = v || ''; $('type').value = ''; $('repo').value = ''; render(); };
['q', 'v', 'type', 'repo'].forEach((id) => $(id).addEventListener('input', render));
document.querySelectorAll('.examples button').forEach((b) => b.addEventListener('click', () => set(b.dataset.q, b.dataset.v)));
document.querySelectorAll('a.pkg').forEach((a) => a.addEventListener('click', () => set(a.dataset.search, '')));
render();
const links = [...document.querySelectorAll('nav.tabs a')];
const observer = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) links.forEach((l) => l.classList.toggle('active', l.hash === '#' + e.target.id)); }), { rootMargin: '-45% 0px -50% 0px' });
document.querySelectorAll('section[id]').forEach((s) => observer.observe(s));
`;

/** Renders a self-contained HTML report: overview, interactive package search and printable runtime/repository tables. */
export function renderHtmlReport(inventory, { title = 'Dependency inventory' } = {}) {
	const short = shortNamer(inventory.repos);
	const failed = inventory.repos.filter((repo) => repo.error).length;
	const versions = inventory.packages.reduce((total, pkg) => total + Object.keys(pkg.versions).length, 0);
	const runtimeCount = new Set(inventory.repos.flatMap((repo) => repo.runtimes.map((runtime) => `${runtime.type}:${runtime.name}:${runtime.version}`))).size;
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
<p>Generated ${escapeHtml(generated)} UTC${inventory.source?.runUrl ? ` · <a href="${escapeHtml(inventory.source.runUrl)}">workflow run</a>` : ''}</p>
</div></header>

<div class="wrap">
<div class="stats">
<div class="stat"><strong>${inventory.repos.length}</strong><span>repositories</span></div>
<div class="stat"><strong>${inventory.packages.length.toLocaleString('en-GB')}</strong><span>packages</span></div>
<div class="stat"><strong>${versions.toLocaleString('en-GB')}</strong><span>package versions</span></div>
<div class="stat"><strong>${runtimeCount}</strong><span>runtimes &amp; technologies</span></div>
<div class="stat ${failed ? 'bad' : 'ok'}"><strong>${failed}</strong><span>failed scans</span></div>
</div>
</div>

<nav class="tabs"><div class="wrap">
<a href="#overview">At a glance</a><a href="#packages">Package search</a><a href="#runtimes">Runtimes &amp; technologies</a><a href="#repositories">Repositories</a>
</div></nav>

<main class="wrap">
${overview(inventory, short)}

<section id="packages" class="no-print">
<h2>Package search</h2>
<div class="card">
<div class="filters">
<label>Package<input id="q" type="search" placeholder="e.g. axios" autocomplete="off"></label>
<label>Version range<input id="v" type="search" placeholder="e.g. <1.8.2, ^4.17, 18.x" autocomplete="off"></label>
<label>Type<select id="type"><option value="">All types</option></select></label>
<label>Repository<input id="repo" type="search" placeholder="e.g. defects" autocomplete="off"></label>
</div>
<div class="examples"><span class="muted">Try:</span>
<button data-q="axios" data-v="<1.8.2">axios &lt;1.8.2</button>
<button data-q="lodash" data-v="<4.17.21">lodash &lt;4.17.21</button>
<button data-q="jsonwebtoken" data-v="<9">jsonwebtoken &lt;9</button>
<button data-q="actions/checkout" data-v="">actions/checkout</button>
</div>
</div>
<p id="count" class="result-count"></p>
<div class="card"><div class="table-wrap"><table><thead><tr><th>Package</th><th>Type</th><th>Version</th><th>Repositories</th></tr></thead><tbody id="results"></tbody></table></div></div>
</section>

<section id="runtimes">
<h2>Runtimes &amp; technologies</h2>
${runtimeSections(inventory, short)}
</section>

<section id="repositories">
<h2>Repositories</h2>
${repoTable(inventory, short)}
</section>

<footer>Package versions come from lockfiles where present (otherwise the declared range). Hover a repository for the files a version was found in.</footer>
</main>

<script type="application/json" id="inventory-data">${embedded}</script>
<script>${versionRangeSource}
${SCRIPT}</script>
</body>
</html>
`;
}
