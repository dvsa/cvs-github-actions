import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { groupRuntimes } from './inventory.mjs';

const versionRangeSource = readFileSync(fileURLToPath(new URL('./version-range.mjs', import.meta.url)), 'utf8').replace(/^export /gm, '');

const escapeHtml = (value) =>
	String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const repoLink = (repo) => (repo.url ? `<a href="${escapeHtml(repo.url)}">${escapeHtml(repo.name)}</a>` : escapeHtml(repo.name));

const TYPE_LABELS = {
	runtime: 'Runtimes',
	lambda: 'AWS Lambda runtimes',
	container: 'Container images',
	tooling: 'Tooling',
	'terraform-provider': 'Terraform providers',
	ci: 'CI tool versions',
};

function runtimeSections(inventory) {
	const groups = groupRuntimes(inventory);
	const types = [...new Set(groups.map((group) => group.type))].sort((a, b) => Object.keys(TYPE_LABELS).indexOf(a) - Object.keys(TYPE_LABELS).indexOf(b));
	return types
		.map((type) => {
			const rows = groups
				.filter((group) => group.type === type)
				.map(
					(group) => `<tr><td><code>${escapeHtml(group.name)}</code></td><td><code>${escapeHtml(group.version)}</code></td><td>${group.repos
						.map((repo) => `<div>${repoLink(repo)} <span class="muted">${escapeHtml(repo.paths.join(', '))}</span></div>`)
						.join('')}</td></tr>`,
				)
				.join('');
			return `<h3>${escapeHtml(TYPE_LABELS[type] ?? type)}</h3><table><thead><tr><th>Name</th><th>Version</th><th>Repositories</th></tr></thead><tbody>${rows}</tbody></table>`;
		})
		.join('');
}

function repoTable(inventory) {
	const rows = inventory.repos
		.map((repo) => {
			const runtimes = repo.runtimes
				.filter((runtime) => ['runtime', 'lambda'].includes(runtime.type))
				.map((runtime) => `<code>${escapeHtml(runtime.name === 'aws-lambda' ? runtime.version : `${runtime.name} ${runtime.version}`)}</code>`)
				.join(' ');
			return `<tr><td>${repoLink(repo)}${repo.commit ? `<div class="muted">${escapeHtml(repo.commit.slice(0, 7))}</div>` : ''}</td><td>${escapeHtml(repo.languages.slice(0, 4).join(', '))}</td><td>${runtimes}</td><td>${repo.packageCount}</td><td>${repo.pushedAt ? escapeHtml(repo.pushedAt.slice(0, 10)) : '—'}</td><td>${repo.error ? `<span class="error">${escapeHtml(repo.error)}</span>` : '✔'}</td></tr>`;
		})
		.join('');
	return `<table><thead><tr><th>Repository</th><th>Languages</th><th>Runtimes</th><th>Packages</th><th>Last push</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const STYLES = `
body { font-family: system-ui, -apple-system, "Segoe UI", Arial, sans-serif; color: #0b0c0c; margin: 2rem; line-height: 1.4; }
h1 { margin-bottom: 0.25rem; }
h2 { border-bottom: 2px solid #b1b4b6; padding-bottom: 0.25rem; margin-top: 2rem; }
table { border-collapse: collapse; width: 100%; font-size: 0.875rem; margin-bottom: 1rem; }
th, td { border: 1px solid #b1b4b6; padding: 0.35rem 0.5rem; text-align: left; vertical-align: top; }
th { background: #f3f2f1; }
tr { break-inside: avoid; }
code { white-space: nowrap; background: #f3f2f1; padding: 0 0.2rem; }
.muted { color: #505a5f; font-size: 0.8rem; }
.error { color: #d4351c; }
.stats { display: flex; gap: 2rem; flex-wrap: wrap; }
.stats div { font-size: 0.875rem; } .stats strong { display: block; font-size: 1.75rem; }
.filters { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); gap: 1rem; margin-bottom: 1rem; }
.filters label { display: flex; flex-direction: column; font-weight: 600; gap: 0.25rem; }
.filters input, .filters select { font: inherit; padding: 0.35rem; border: 2px solid #0b0c0c; }
@media print { .no-print { display: none; } body { margin: 0; } a { color: inherit; text-decoration: none; } @page { size: A4 landscape; margin: 12mm; } }
`;

const SCRIPT = `
const data = JSON.parse(document.getElementById('inventory-data').textContent);
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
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
  $('count').textContent = rows.length > shown.length ? 'Showing the first ' + shown.length + ' of ' + rows.length + ' matches.' : rows.length + ' matches.';
  $('results').innerHTML = shown.map(({ pkg, version, occurrences }) => '<tr><td><code>' + esc(pkg.name) + '</code></td><td>' + esc(pkg.type) + '</td><td><code>' + esc(version) + '</code></td><td>' +
    occurrences.map(([r, ...p]) => { const repo = data.repos[r]; return '<div><a href="' + esc(repo.url || '#') + '">' + esc(repo.name) + '</a> <span class="muted">' + esc(p.map((i) => data.paths[i]).join(', ')) + '</span></div>'; }).join('') + '</td></tr>').join('');
}
['q', 'v', 'type', 'repo'].forEach((id) => $(id).addEventListener('input', render));
render();
`;

/** Renders a self-contained HTML report: printable runtime/repository tables plus an interactive package search. */
export function renderHtmlReport(inventory, { title = 'Dependency inventory' } = {}) {
	const failed = inventory.repos.filter((repo) => repo.error).length;
	const versions = inventory.packages.reduce((total, pkg) => total + Object.keys(pkg.versions).length, 0);
	const embedded = JSON.stringify(inventory).replace(/</g, '\\u003c');
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p class="muted">Generated ${escapeHtml(new Date(inventory.generatedAt).toUTCString())}${inventory.source?.runUrl ? ` · <a href="${escapeHtml(inventory.source.runUrl)}">workflow run</a>` : ''}</p>
<div class="stats">
<div><strong>${inventory.repos.length}</strong>repositories</div>
<div><strong>${failed}</strong>failed scans</div>
<div><strong>${inventory.packages.length}</strong>packages</div>
<div><strong>${versions}</strong>package versions</div>
</div>

<section class="no-print">
<h2>Package search</h2>
<div class="filters">
<label>Package<input id="q" type="search" placeholder="e.g. axios"></label>
<label>Version<input id="v" type="search" placeholder="e.g. &lt;1.8.2, ^4.17, 18.x"></label>
<label>Type<select id="type"><option value="">All</option></select></label>
<label>Repository<input id="repo" type="search" placeholder="e.g. cvs-svc"></label>
</div>
<p id="count" class="muted"></p>
<table><thead><tr><th>Package</th><th>Type</th><th>Version</th><th>Repositories</th></tr></thead><tbody id="results"></tbody></table>
</section>

<h2>Runtimes &amp; technologies</h2>
${runtimeSections(inventory)}

<h2>Repositories</h2>
${repoTable(inventory)}

<script type="application/json" id="inventory-data">${embedded}</script>
<script>${versionRangeSource}
${SCRIPT}</script>
</body>
</html>
`;
}
