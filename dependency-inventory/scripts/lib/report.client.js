// Client-side behaviour for report.html. Inlined after version-range.mjs (which provides compileRange).
const data = JSON.parse(document.getElementById('inventory-data').textContent);
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const owners = new Set(data.repos.map((r) => r.name.split('/')[0]));
const short = (name) => (owners.size === 1 ? name.split('/').slice(1).join('/') : name);
const plural = (n, word, many) => n + ' ' + (n === 1 ? word : many || word + 's');

const SEVERITIES = ['Critical', 'High', 'Medium', 'Low', 'Negligible', 'Unknown'];
const sevRank = (s) => SEVERITIES.indexOf(s);
const sevBadge = (s) => '<span class="sev s-' + esc(s.toLowerCase()) + '">' + esc(s) + '</span>';
const KEV_BADGE = '<span class="kev" title="Listed in the CISA Known Exploited Vulnerabilities catalogue">Known exploited</span>';
const pct = (v) => (v == null ? '—' : (v * 100 >= 10 ? (v * 100).toFixed(0) : (v * 100).toFixed(1)) + '%');
const vulnHref = (id) => '#vuln=' + encodeURIComponent(id);
const repoHref = (r) => '#repo=' + encodeURIComponent(data.repos[r].name);
const fileUrl = (repo, path) => (repo.url && repo.commit ? repo.url + '/blob/' + repo.commit + '/' + path.split('/').map(encodeURIComponent).join('/') : null);

/** Rough "what part of the repo is this" tag, so findings in docs sites or CI can be triaged differently from app code. */
function locationOf(path) {
  const p = '/' + path.toLowerCase();
  if (p.includes('/.github/')) return 'CI';
  if (/\/(website|docs?|documentation|storybook)\//.test(p)) return 'Docs';
  if (/\/(tests?|__tests__|e2e|cypress|integration-tests?)\//.test(p)) return 'Tests';
  if (/\/(scripts?|tools?|bin)\//.test(p)) return 'Scripts';
  if (/\/(infra|infrastructure|terraform)\//.test(p) || /(\.tf|\.terraform\.lock\.hcl)$/.test(p)) return 'Infra';
  return 'App';
}
const LOCATIONS = ['App', 'CI', 'Docs', 'Scripts', 'Tests', 'Infra'];
const locTag = (l) => '<span class="loc" data-loc="' + l + '">' + l + '</span>';

function fileLink(repo, path) {
  const url = fileUrl(repo, path);
  return locTag(locationOf(path)) + ' ' + (url ? '<a class="mono" href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(path) + '</a>' : '<span class="mono">' + esc(path) + '</span>');
}

// ---- Direct / transitive (from Dependabot alerts) --------------------------------------------------------------
const dependabotOn = (r) => Boolean(data.repos[r].dependabot && data.repos[r].dependabot.scanned);
// Without Dependabot data anywhere, direct/transitive badges, hints and filters are left out rather than all saying "Unknown".
const dependabotAny = data.repos.some((repo, r) => dependabotOn(r));
const dependabotStatus = (repo) => repo.dependabot ? repo.dependabot.status || (repo.dependabot.scanned ? 'enabled' : /disabled/i.test(repo.dependabot.error || '') ? 'disabled' : 'error') : null;
function dependabotBanner(repo) {
  const status = dependabotStatus(repo);
  if (status === 'disabled') {
    return '<div class="banner warn"><strong>Dependabot alerts are disabled.</strong> GitHub won\'t warn anyone when a dependency here becomes vulnerable' + (dependabotAny ? ', and direct/transitive is unknown' : '') + '.' +
      (repo.url ? ' <a href="' + esc(repo.url + '/settings/security_analysis') + '" target="_blank" rel="noopener">Enable in Settings → Code security →</a>' : '') + '</div>';
  }
  if (status && status !== 'enabled') return '<div class="banner info">Couldn\'t check Dependabot alerts: ' + esc(repo.dependabot.error || 'unknown error') + '.</div>';
  return '';
}
const val = (id) => ($(id) ? $(id).value : '');
const relCache = new Map();
function relationOf(pkg, version, r, pathIndex) {
  const key = pkg.type + '\u0000' + pkg.name + '\u0000' + version;
  if (!relCache.has(key)) relCache.set(key, new Map(((pkg.relationships && pkg.relationships[version]) || []).map(([rr, pp, rel, scope, ...alerts]) => [rr + ':' + pp, { rel, scope, alerts }])));
  return relCache.get(key).get(r + ':' + pathIndex) || null;
}
const relKind = (relation) => (relation && (relation.rel === 'direct' || relation.rel === 'transitive') ? relation.rel : 'unknown');
function relBadge(relation, r) {
  if (!dependabotAny) return '';
  const repo = data.repos[r];
  if (!relation || relKind(relation) === 'unknown') {
    const why = !repo.dependabot ? 'Dependabot alerts were not read' : !repo.dependabot.scanned ? repo.dependabot.error || 'Dependabot alerts are not available' : 'Dependabot has no open alert for this package here';
    return '<span class="dep dep-unknown" title="' + esc('Direct or transitive is unknown: ' + why) + '">Unknown</span>';
  }
  const label = relation.rel === 'direct' ? 'Direct' : 'Transitive';
  const help = relation.rel === 'direct' ? 'Declared in this manifest' : 'Pulled in by another dependency';
  return '<span class="dep dep-' + relation.rel + '" title="' + help + ' (from Dependabot)">' + label + '</span>' +
    (relation.scope === 'development' ? ' <span class="dep dep-dev" title="Only needed for development/build, not at runtime">Dev</span>' : '') +
    (repo.url ? relation.alerts.map((n) => ' <a class="dep-alert" href="' + esc(repo.url + '/security/dependabot/' + n) + '" target="_blank" rel="noopener" title="Open the Dependabot alert">#' + n + '</a>').join('') : '');
}

// ---- Vulnerability index ----------------------------------------------------------------------------------------
const scanned = (r) => Boolean(data.repos[r].vulnerabilities && data.repos[r].vulnerabilities.scanned);
const advs = (data.advisories || []).map((a) => ({ a, affected: [], repos: new Set(), hits: [], fixable: false, search: '' }));
const repoFindings = data.repos.map(() => new Map());
for (const pkg of data.packages) {
  for (const [version, list] of Object.entries(pkg.advisories || {})) {
    const occurrences = pkg.versions[version] || [];
    for (const [index, fixState, ...fixVersions] of list) {
      const entry = advs[index];
      const item = { pkg, version, fixState, fixVersions, occurrences: occurrences.filter(([r]) => scanned(r)) };
      entry.affected.push(item);
      if (fixVersions.length) entry.fixable = true;
      for (const [r, ...p] of item.occurrences) {
        const paths = p.map((x) => data.paths[x]);
        const relations = p.map((x) => relationOf(item.pkg, version, r, x));
        entry.repos.add(r);
        if (!p.length) entry.hits.push([r, '', 'unknown', null]);
        p.forEach((x, i) => entry.hits.push([r, locationOf(paths[i]), relKind(relations[i]), relations[i] && relations[i].scope]));
        const finding = repoFindings[r].get(entry) || [];
        finding.push({ item, paths, relations });
        repoFindings[r].set(entry, finding);
      }
    }
  }
}
for (const e of advs) e.search = [e.a.id, ...(e.a.aliases || []), e.a.title || '', ...e.affected.map((x) => x.pkg.name + '@' + x.version)].join(' ').toLowerCase();
const byId = new Map(advs.flatMap((e) => [e.a.id, ...(e.a.aliases || [])].map((id) => [id.toUpperCase(), e])));
const byPriority = (x, y) => Number(Boolean(y.a.kev)) - Number(Boolean(x.a.kev)) || sevRank(x.a.severity) - sevRank(y.a.severity) || (y.a.risk || 0) - (x.a.risk || 0) || x.a.id.localeCompare(y.a.id);
const SORTS = {
  priority: byPriority,
  risk: (x, y) => (y.a.risk || 0) - (x.a.risk || 0) || byPriority(x, y),
  epss: (x, y) => (y.a.epss || 0) - (x.a.epss || 0) || byPriority(x, y),
  cvss: (x, y) => (y.a.cvss || 0) - (x.a.cvss || 0) || byPriority(x, y),
  repos: (x, y) => y.repos.size - x.repos.size || byPriority(x, y),
};
const fixText = (items) => {
  const fixes = [...new Set(items.flatMap((x) => x.fixVersions))];
  if (fixes.length) return fixes.map((f) => '<span class="fix">' + esc(f) + '</span>').join(' ');
  return items.some((x) => x.fixState === 'wont-fix') ? '<span class="muted">Won’t fix</span>' : '<span class="muted">No fix yet</span>';
};
const pkgList = (items, max) => {
  const labels = [...new Set(items.map((x) => x.pkg.name + '@' + x.version))];
  return labels.slice(0, max).map((l) => '<code>' + esc(l) + '</code>').join(' ') + (labels.length > max ? ' <span class="muted">+' + (labels.length - max) + '</span>' : '');
};
const kindTags = (kinds) =>
  ['direct', 'transitive']
    .filter((k) => kinds.includes(k))
    .map((k) => '<span class="dep dep-' + k + '">' + (k === 'direct' ? 'Direct' : 'Transitive') + '</span>')
    .join(' ');

// ---- Vulnerability explorer -------------------------------------------------------------------------------------
const activeSev = new Set(SEVERITIES);
function setupVulns() {
  const sevCounts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  advs.forEach((e) => (sevCounts[e.a.severity] += 1));
  $('vsev').innerHTML = SEVERITIES.filter((s) => sevCounts[s] || sevRank(s) < 4)
    .map((s) => '<button type="button" class="sev-toggle s-' + s.toLowerCase() + '" aria-pressed="true" data-sev="' + s + '">' + s + ' <b>' + sevCounts[s] + '</b></button>')
    .join('');
  $('vrepo').innerHTML += data.repos
    .map((repo, r) => [repo, r])
    .filter(([repo]) => repo.vulnerabilities && repo.vulnerabilities.scanned)
    .sort((x, y) => x[0].name.localeCompare(y[0].name))
    .map(([repo, r]) => '<option value="' + r + '">' + esc(short(repo.name)) + ' (' + repo.vulnerabilities.counts.total + ')</option>')
    .join('');
  const locs = new Set(advs.flatMap((e) => e.hits.map(([, l]) => l)));
  $('vloc').innerHTML += LOCATIONS.filter((l) => locs.has(l)).map((l) => '<option>' + l + '</option>').join('');
  $('vsev').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-sev]');
    if (!button) return;
    const sev = button.dataset.sev;
    activeSev.has(sev) ? activeSev.delete(sev) : activeSev.add(sev);
    renderVulns();
  });
  ['vq', 'vfix', 'vkev', 'vrepo', 'vloc', 'vdep', 'vscope', 'vsort'].forEach((id) => $(id) && $(id).addEventListener('input', renderVulns));
  $('vreset').addEventListener('click', () => setVulnFilters({}));
  $('vcsv').addEventListener('click', exportCsv);
  renderVulns();
}

function setVulnFilters({ q = '', severities = SEVERITIES, kev = false, repo = '', fix = '', loc = '', dep = '', scope = '' }) {
  $('vq').value = q;
  if ($('vdep')) $('vdep').value = dep;
  if ($('vscope')) $('vscope').value = scope;
  $('vkev').checked = kev;
  $('vrepo').value = repo;
  $('vfix').value = fix;
  $('vloc').value = loc;
  activeSev.clear();
  severities.forEach((s) => activeSev.add(s));
  renderVulns();
}

/** Predicate for individual findings (repo + file) given the repository/location/dependency filters, or null if none are set. */
function hitFilter() {
  const repo = $('vrepo').value === '' ? null : Number($('vrepo').value);
  const loc = $('vloc').value;
  const dep = val('vdep');
  const scope = val('vscope');
  if (repo === null && !loc && !dep && !scope) return null;
  return ([r, l, kind, s]) => (repo === null || r === repo) && (!loc || l === loc) && (!dep || kind === dep) && (!scope || s === scope);
}
const matchingRepos = (e, filter) => (filter ? new Set(e.hits.filter(filter).map(([r]) => r)) : e.repos);

function filteredVulns() {
  const terms = $('vq').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const fix = $('vfix').value;
  const kev = $('vkev').checked;
  const hitMatches = hitFilter();
  return advs
    .filter(
      (e) =>
        activeSev.has(e.a.severity) &&
        (!kev || e.a.kev) &&
        (!fix || (fix === 'fixable') === e.fixable) &&
        terms.every((t) => e.search.includes(t)) &&
        (!hitMatches || e.hits.some(hitMatches)),
    )
    .sort(SORTS[$('vsort').value] || byPriority);
}

function renderVulns() {
  document.querySelectorAll('#vsev button').forEach((b) => b.setAttribute('aria-pressed', String(activeSev.has(b.dataset.sev))));
  const rows = filteredVulns();
  const shown = rows.slice(0, 300);
  const filter = hitFilter();
  const repos = new Set(rows.flatMap((e) => [...matchingRepos(e, filter)]));
  const bySev = SEVERITIES.map((s) => [s, rows.filter((e) => e.a.severity === s).length]).filter(([, n]) => n);
  $('vcount').innerHTML =
    (rows.length > shown.length ? 'Showing ' + shown.length + ' of ' : '') +
    plural(rows.length, 'advisory', 'advisories') +
    ' across ' + plural(repos.size, 'repository', 'repositories') +
    (bySev.length ? ' <span class="muted">· ' + bySev.map(([s, n]) => n + ' ' + s).join(' · ') + '</span>' : '');
  $('vresults').innerHTML = shown.length
    ? shown
        .map(
          (e) =>
            '<tr class="clickable" data-vuln="' + esc(e.a.id) + '"><td>' + sevBadge(e.a.severity) + '</td><td class="advisory"><a href="' + esc(vulnHref(e.a.id)) + '"><strong>' + esc(e.a.id) + '</strong></a>' +
            (e.a.kev ? ' ' + KEV_BADGE : '') + (e.a.aliases && e.a.aliases.length ? ' <span class="muted mono">' + esc(e.a.aliases.join(', ')) + '</span>' : '') +
            '<div class="summary">' + esc(e.a.title || '') + '</div></td><td>' + pkgList(e.affected, 3) + '<div class="dep-tags">' + kindTags(e.hits.map((h) => h[2])) + '</div></td><td>' + fixText(e.affected) + '</td><td class="num">' + pct(e.a.epss) + '</td><td class="num">' + matchingRepos(e, filter).size + '</td></tr>',
        )
        .join('')
    : '<tr><td colspan="6" class="empty">' + (advs.length ? 'No advisories match these filters.' : 'No known vulnerabilities were found. 🎉') + '</td></tr>';
}

function exportCsv() {
  const cell = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const lines = [['severity', 'advisory', 'aliases', 'known_exploited', 'package', 'type', 'version', 'fix_versions', 'epss', 'cvss', 'risk', 'repository', 'path', 'relationship', 'scope', 'dependabot_alerts', 'title'].join(',')];
  for (const e of filteredVulns()) {
    for (const item of e.affected) {
      for (const [r, ...p] of item.occurrences) {
        for (const x of p.length ? p : [null]) {
          const relation = x === null ? null : relationOf(item.pkg, item.version, r, x);
          const alerts = relation && data.repos[r].url ? relation.alerts.map((n) => data.repos[r].url + '/security/dependabot/' + n).join(' ') : '';
          lines.push([e.a.severity, e.a.id, (e.a.aliases || []).join(' '), e.a.kev ? 'yes' : '', item.pkg.name, item.pkg.type, item.version, item.fixVersions.join(' '), e.a.epss, e.a.cvss, e.a.risk, data.repos[r].name, x === null ? '' : data.paths[x], relKind(relation), (relation && relation.scope) || '', alerts, e.a.title].map(cell).join(','));
        }
      }
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
  link.download = 'vulnerabilities.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// ---- Drill-down drawer ------------------------------------------------------------------------------------------
const metric = (label, value, help) => '<div class="metric"' + (help ? ' title="' + esc(help) + '"' : '') + '><span>' + esc(label) + '</span><strong>' + (value == null || value === '' ? '—' : value) + '</strong></div>';

function vulnView(e) {
  const a = e.a;
  const cves = [a.id, ...(a.aliases || [])].filter((id) => /^CVE-/i.test(id));
  const refs = [
    ...(/^GHSA-/i.test(a.id) ? ['https://github.com/advisories/' + a.id] : []),
    ...cves.map((id) => 'https://nvd.nist.gov/vuln/detail/' + id),
    ...(a.urls || []),
  ];
  const kev = a.kev
    ? '<div class="banner bad"><strong>🚨 Known to be exploited in the wild.</strong> Added to the CISA KEV catalogue on ' + esc(a.kev.dateAdded || '?') +
      (a.kev.dueDate ? ' (federal remediation due ' + esc(a.kev.dueDate) + ')' : '') + '. Ransomware use: <strong>' + esc(a.kev.ransomware || 'Unknown') + '</strong>.' +
      (a.kev.requiredAction ? '<div class="muted">Required action: ' + esc(a.kev.requiredAction) + '</div>' : '') + '</div>'
    : '';
  const rows = e.affected
    .flatMap((item) =>
      item.occurrences.map(([r, ...p]) => {
        const repo = data.repos[r];
        return '<tr><td><code>' + esc(item.pkg.name) + '</code> <span class="badge" data-type="' + esc(item.pkg.type) + '">' + esc(item.pkg.type) + '</span></td><td><span class="ver-pill">' + esc(item.version) + '</span></td><td>' + fixText([item]) +
          '</td><td><a class="chip" href="' + esc(repoHref(r)) + '">' + esc(short(repo.name)) + '</a></td><td class="files">' + p.map((x) => '<div>' + fileLink(repo, data.paths[x]) + ' ' + relBadge(relationOf(item.pkg, item.version, r, x), r) + '</div>').join('') + '</td></tr>';
      }),
    )
    .join('');
  const types = new Set(e.affected.map((x) => x.pkg.type));
  const names = [...new Set(e.affected.map((x) => x.pkg.name))];
  const kinds = new Set(e.hits.map((h) => h[2]));
  const name = esc(names[0]);
  const whyCommands = [
    types.has('npm') ? '<code>npm ls ' + name + '</code>' : '',
    types.has('java-archive') ? '<code>mvn dependency:tree -Dincludes=:' + name + '</code> / <code>gradle dependencyInsight --dependency ' + name + '</code>' : '',
    types.has('php-composer') ? '<code>composer why ' + name + '</code>' : '',
    types.has('python') ? '<code>pipdeptree -r -p ' + name + '</code>' : '',
    types.has('go-module') ? '<code>go mod why -m ' + name + '</code>' : '',
  ].filter(Boolean);
  const pins = [
    types.has('npm') ? '<code>overrides</code> in package.json' : '',
    types.has('java-archive') ? '<code>dependencyManagement</code> (Maven) or a constraint (Gradle)' : '',
    types.has('php-composer') ? 'requiring the fixed version directly in composer.json' : '',
  ].filter(Boolean);
  const blind = dependabotAny ? [...new Set(e.hits.filter((h) => h[2] === 'unknown' && !dependabotOn(h[0])).map((h) => short(data.repos[h[0]].name)))] : [];
  const hints = [
    kinds.has('direct') ? '<strong>Direct:</strong> it is declared in the manifest, so bump it there to a fixed version.' : '',
    kinds.has('transitive') || (kinds.has('unknown') && whyCommands.length)
      ? '<strong>' + (kinds.has('transitive') ? 'Transitive' : 'If transitive') + ':</strong> another package pulls it in. ' + (whyCommands.length ? 'Find which with ' + whyCommands.join(' or ') + ', then upgrade' : 'Upgrade') + ' that parent' +
        (pins.length ? ', or if it has no fix yet, force the version with ' + pins.join(' / ') : '') + '. Regenerating the lockfile is often enough when the parent’s range already allows the fix.'
      : '',
    blind.length ? 'Direct/transitive is unknown in ' + esc(blind.join(', ')) + ' because Dependabot alerts aren’t available there (disabled, or the token can’t read them).' : '',
    types.has('github-action') || types.has('github-action-workflow') ? 'Update the <code>uses:</code> reference in the workflow, ideally pinned to a full commit SHA. Check recent run logs for leaked secrets and rotate anything exposed.' : '',
  ].filter(Boolean);
  return (
    '<div class="dv-head">' + sevBadge(a.severity) + (a.kev ? ' ' + KEV_BADGE : '') + '<h2>' + esc(a.id) + '</h2>' +
    (a.aliases && a.aliases.length ? '<div class="mono muted">' + esc(a.aliases.join(' · ')) + '</div>' : '') + '</div>' +
    '<p class="dv-title">' + esc(a.title || '') + '</p>' + kev +
    '<div class="metrics">' + metric('CVSS', a.cvss != null ? a.cvss.toFixed(1) : null, 'Highest CVSS base score reported') + metric('EPSS', pct(a.epss), 'Estimated probability of exploitation in the next 30 days (FIRST EPSS)') +
    metric('EPSS percentile', a.epssPercentile != null ? (a.epssPercentile * 100).toFixed(1) + '%' : null, 'Share of all CVEs with a lower EPSS score') + metric('Risk', a.risk != null ? a.risk.toFixed(1) : null, 'grype risk score: likelihood × severity, 0–100') +
    metric('Repositories', e.repos.size) + metric('Fix', e.fixable ? 'Available' : 'None yet') + '</div>' +
    '<h3>Where it is</h3><div class="table-wrap flush"><table><thead><tr><th>Package</th><th>Installed</th><th>Fixed in</th><th>Repository</th><th>Found in</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    (hints.length ? '<h3>How to fix</h3><ul class="hints">' + hints.map((h) => '<li>' + h + '</li>').join('') + '</ul>' : '') +
    '<h3>Description</h3><div class="desc">' + esc(a.description || a.title || 'No description available.') + '</div>' +
    (a.cwes && a.cwes.length ? '<h3>Weakness</h3><div class="chips">' + a.cwes.map((c) => '<a class="chip" target="_blank" rel="noopener" href="https://cwe.mitre.org/data/definitions/' + esc(String(c).replace(/\D/g, '')) + '.html">' + esc(c) + '</a>').join('') + '</div>' : '') +
    '<h3>References</h3><ul class="refs">' + [...new Set(refs)].map((u) => '<li><a href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(u) + '</a></li>').join('') + '</ul>'
  );
}

/** Unique paths across findings, keeping a known relation over an unknown one. */
function pathRelations(hits) {
  const byPath = new Map();
  hits.forEach((h) => h.paths.forEach((path, i) => { if (!byPath.get(path)) byPath.set(path, h.relations[i]); }));
  return byPath;
}

function repoView(r) {
  const repo = data.repos[r];
  const v = repo.vulnerabilities;
  const runtimes = (repo.runtimes || []).filter((x) => x.type === 'runtime' || x.type === 'lambda').map((x) => '<span class="ver-pill">' + esc(x.name === 'aws-lambda' ? 'λ ' + x.version : x.name + ' ' + x.version) + '</span>').join(' ');
  let body;
  if (!v || !v.scanned) {
    body = '<div class="banner warn">Vulnerabilities were not scanned for this repository' + (v && v.error ? ': ' + esc(v.error) : repo.error ? ': ' + esc(repo.error) : '.') + '</div>';
  } else if (!v.counts.total) {
    body = '<div class="banner ok">No known vulnerabilities found. 🎉</div>';
  } else {
    const findings = [...repoFindings[r].entries()].sort((x, y) => byPriority(x[0], y[0]));
    const kindsOf = (hits) => new Set(hits.flatMap((h) => h.relations.map(relKind)));
    const direct = findings.filter(([, hits]) => kindsOf(hits).has('direct')).length;
    const transitiveOnly = findings.filter(([, hits]) => { const k = kindsOf(hits); return k.has('transitive') && !k.has('direct'); }).length;
    body =
      '<div class="metrics">' + SEVERITIES.slice(0, 4).map((s) => metric(s, v.counts[s])).join('') + metric('Known exploited', v.counts.kev) + metric('Fixable', v.counts.fixable + ' / ' + v.counts.total) +
      (dependabotOn(r) ? metric('Direct', direct, 'Advisories in a package this repository declares itself') + metric('Transitive only', transitiveOnly, 'Advisories only in packages pulled in by other dependencies') : '') + '</div>' +
      '<p><button type="button" class="link-button" data-filter-repo="' + r + '">Show these in the vulnerabilities list →</button></p>' +
      SEVERITIES.map((s) => {
        const group = findings.filter(([e]) => e.a.severity === s);
        if (!group.length) return '';
        return '<h3>' + sevBadge(s) + ' ' + group.length + '</h3><div class="table-wrap flush"><table><tbody>' + group.map(([e, hits]) =>
          '<tr class="clickable" data-vuln="' + esc(e.a.id) + '"><td class="nowrap"><a href="' + esc(vulnHref(e.a.id)) + '"><strong>' + esc(e.a.id) + '</strong></a>' + (e.a.kev ? '<div>' + KEV_BADGE + '</div>' : '') +
          '</td><td>' + pkgList(hits.map((h) => h.item), 4) + ' → ' + fixText(hits.map((h) => h.item)) + '<div class="summary">' + esc(e.a.title || '') + '</div></td><td class="files">' +
          [...pathRelations(hits)].map(([path, relation]) => '<div>' + fileLink(repo, path) + ' ' + relBadge(relation, r) + '</div>').join('') + '</td></tr>').join('') + '</tbody></table></div>';
      }).join('');
  }
  return (
    '<div class="dv-head"><span class="pill">Repository</span><h2>' + esc(short(repo.name)) + '</h2>' +
    (repo.url ? '<a href="' + esc(repo.url) + '" target="_blank" rel="noopener">Open on GitHub ↗</a>' : '') + '</div>' +
    '<p class="muted">' + [repo.defaultBranch && repo.commit ? esc(repo.defaultBranch) + ' @ <span class="mono">' + esc(repo.commit.slice(0, 7)) + '</span>' : '', repo.pushedAt ? 'last push ' + esc(repo.pushedAt.slice(0, 10)) : '', plural(repo.packageCount || 0, 'package')].filter(Boolean).join(' · ') + '</p>' +
    (runtimes ? '<p>' + runtimes + '</p>' : '') + dependabotBanner(repo) + body
  );
}

const drawer = $('drawer');
let trail = [];
let returnHash = '';
const isDrawerHash = (hash) => /^#(vuln|repo)=/.test(hash);

function route() {
  const hash = location.hash;
  if (!isDrawerHash(hash)) {
    returnHash = hash;
    trail = [];
    if (drawer.open) drawer.close();
    return;
  }
  const [kind, raw] = hash.slice(1).split(/=(.*)/s);
  const key = decodeURIComponent(raw || '');
  let html = null;
  if (kind === 'vuln' && byId.has(key.toUpperCase())) html = vulnView(byId.get(key.toUpperCase()));
  if (kind === 'repo') {
    const r = data.repos.findIndex((repo) => repo.name === key || short(repo.name) === key);
    if (r >= 0) html = repoView(r);
  }
  if (html === null) html = '<div class="banner warn">Nothing in this report matches <code>' + esc(key) + '</code>.</div>';
  if (trail.length > 1 && trail[trail.length - 2] === hash) trail.pop();
  else if (trail[trail.length - 1] !== hash) trail.push(hash);
  $('drawer-back').hidden = trail.length < 2;
  $('drawer-body').innerHTML = html;
  $('drawer-body').scrollTop = 0;
  if (!drawer.open) drawer.showModal();
}

if (drawer) {
  drawer.addEventListener('close', () => {
    trail = [];
    if (isDrawerHash(location.hash)) history.replaceState(null, '', location.pathname + location.search + returnHash);
  });
  drawer.addEventListener('click', (event) => {
    if (event.target === drawer) drawer.close();
    const filter = event.target.closest('[data-filter-repo]');
    if (filter) {
      drawer.close();
      setVulnFilters({ repo: filter.dataset.filterRepo });
      $('vulnerabilities').scrollIntoView();
    }
  });
  $('drawer-close').addEventListener('click', () => drawer.close());
  $('drawer-back').addEventListener('click', () => history.back());
  $('drawer-copy').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(location.href);
      button.textContent = 'Copied';
    } catch {
      window.prompt('Copy this link', location.href);
    }
    setTimeout(() => (button.textContent = 'Copy link'), 1500);
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('click', (event) => {
    const row = event.target.closest('tr[data-vuln]');
    if (row && !event.target.closest('a, button')) location.hash = vulnHref(row.dataset.vuln);
  });
}

// ---- Package search ---------------------------------------------------------------------------------------------
const hasVulns = Boolean($('vulnerabilities'));
const types = [...new Set(data.packages.map((p) => p.type))].sort();
$('type').innerHTML += types.map((t) => '<option>' + esc(t) + '</option>').join('');

function vulnCell(pkg, version) {
  const list = (pkg.advisories && pkg.advisories[version]) || [];
  if (!list.length) return '<span class="muted">—</span>';
  const worst = list.map(([i]) => advs[i].a.severity).sort((x, y) => sevRank(x) - sevRank(y))[0];
  return '<button type="button" class="vuln-link" data-pkg="' + esc(pkg.name + '@' + version) + '" data-ids="' + esc(list.map(([i]) => advs[i].a.id).join(' ')) + '">' + sevBadge(worst) + ' ' + list.length + '</button>';
}

function render() {
  const needle = $('q').value.trim().toLowerCase();
  const type = $('type').value;
  const repoNeedle = $('repo').value.trim().toLowerCase();
  const vulnerableOnly = hasVulns && $('vulnerable').checked;
  const matches = compileRange($('v').value);
  const rows = [];
  for (const pkg of data.packages) {
    if (type && pkg.type !== type) continue;
    if (needle && !pkg.name.toLowerCase().includes(needle)) continue;
    for (const [version, occurrences] of Object.entries(pkg.versions)) {
      if (vulnerableOnly && !(pkg.advisories && pkg.advisories[version])) continue;
      const filtered = occurrences.filter(([r]) => !repoNeedle || data.repos[r].name.toLowerCase().includes(repoNeedle));
      if (filtered.length && matches(version)) rows.push({ pkg, version, occurrences: filtered });
    }
  }
  const shown = rows.slice(0, 300);
  const repoCount = new Set(rows.flatMap((row) => row.occurrences.map(([r]) => r))).size;
  $('count').textContent = (rows.length > shown.length ? 'Showing ' + shown.length + ' of ' : '') + plural(rows.length, 'match', 'matches') + ' across ' + plural(repoCount, 'repository', 'repositories');
  $('results').innerHTML = shown.length
    ? shown
        .map(
          ({ pkg, version, occurrences }) =>
            '<tr><td><code>' + esc(pkg.name) + '</code></td><td><span class="badge" data-type="' + esc(pkg.type) + '">' + esc(pkg.type) + '</span></td><td><span class="ver-pill">' + esc(version) + '</span></td>' +
            (hasVulns ? '<td>' + vulnCell(pkg, version) + '</td>' : '') + '<td><div class="chips">' +
            occurrences.map(([r, ...p]) => { const repo = data.repos[r]; return '<a class="chip" href="' + esc(hasVulns ? repoHref(r) : repo.url || '#') + '" title="' + esc([repo.name, ...p.map((i) => { const k = relKind(relationOf(pkg, version, r, i)); return data.paths[i] + (k === 'unknown' ? '' : ' (' + k + ')'); })].join('\n')) + '">' + esc(short(repo.name)) + '</a>'; }).join('') +
            '</div></td></tr>',
        )
        .join('')
    : '<tr><td colspan="5" class="empty">No packages match – which, during an incident, is good news.</td></tr>';
}
const set = (q, v) => { $('q').value = q; $('v').value = v || ''; $('type').value = ''; $('repo').value = ''; if (hasVulns) $('vulnerable').checked = false; render(); };
['q', 'v', 'type', 'repo', 'vulnerable'].forEach((id) => $(id) && $(id).addEventListener('input', render));
document.querySelectorAll('.examples button').forEach((b) => b.addEventListener('click', () => set(b.dataset.q, b.dataset.v)));
document.querySelectorAll('a.pkg').forEach((a) => a.addEventListener('click', () => set(a.dataset.search, '')));
$('results').addEventListener('click', (event) => {
  const button = event.target.closest('button.vuln-link');
  if (!button) return;
  const ids = button.dataset.ids.split(' ');
  if (ids.length === 1) return void (location.hash = vulnHref(ids[0]));
  setVulnFilters({ q: button.dataset.pkg });
  $('vulnerabilities').scrollIntoView();
});
render();

// ---- Wiring -----------------------------------------------------------------------------------------------------
if (hasVulns) {
  setupVulns();
  document.querySelectorAll('[data-vfilter]').forEach((el) =>
    el.addEventListener('click', () => {
      const [kind, value] = el.dataset.vfilter.split(':');
      setVulnFilters(kind === 'kev' ? { kev: true } : kind === 'sev' ? { severities: [value] } : {});
    }),
  );
}
const links = [...document.querySelectorAll('nav.tabs a')];
const observer = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) links.forEach((l) => l.classList.toggle('active', l.hash === '#' + e.target.id)); }), { rootMargin: '-45% 0px -50% 0px' });
document.querySelectorAll('section[id]').forEach((s) => observer.observe(s));
if (drawer) route();
