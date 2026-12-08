import React, { useEffect, useMemo, useState } from 'react';
import useBaseUrl from '@docusaurus/useBaseUrl';
import { compareVersionStrings, compileRange } from './versionRange.mjs';
import styles from './styles.module.css';

const TABS = [
	['packages', 'Packages'],
	['runtimes', 'Runtimes & technologies'],
	['repos', 'Repositories'],
];
const DEFAULT_STATE = { tab: 'packages', q: '', v: '', type: '', repo: '' };
const MAX_ROWS = 300;
const COLLAPSE_AFTER = 6;

function useQueryState() {
	const [state, setState] = useState(DEFAULT_STATE);
	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		setState(Object.fromEntries(Object.entries(DEFAULT_STATE).map(([key, value]) => [key, params.get(key) ?? value])));
	}, []);
	const update = (patch) => {
		setState((previous) => {
			const next = { ...previous, ...patch };
			const params = new URLSearchParams();
			Object.entries(next).forEach(([key, value]) => value && value !== DEFAULT_STATE[key] && params.set(key, value));
			const query = params.toString();
			window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
			return next;
		});
	};
	return [state, update];
}

function RepoList({ occurrences, repos, paths }) {
	const items = occurrences.map(([repoIndex, ...pathIndexes]) => {
		const repo = repos[repoIndex];
		const files = pathIndexes.map((index) => (paths ? paths[index] : index));
		return (
			<li key={repo.name}>
				<a href={repo.url ?? undefined} target="_blank" rel="noreferrer">
					{repo.name}
				</a>
				{files.length > 0 && <span className={styles.muted}> — {files.join(', ')}</span>}
			</li>
		);
	});
	if (items.length <= COLLAPSE_AFTER) return <ul className={styles.repoList}>{items}</ul>;
	return (
		<details>
			<summary>{items.length} repositories</summary>
			<ul className={styles.repoList}>{items}</ul>
		</details>
	);
}

function Results({ rows, total, columns, renderRow }) {
	if (total === 0) return <p className={styles.muted}>No matches.</p>;
	return (
		<>
			<p className={styles.muted}>
				{total > rows.length ? `Showing the first ${rows.length} of ${total} matches — refine the filters to see more.` : `${total} match${total === 1 ? '' : 'es'}.`}
			</p>
			<div className={styles.tableWrapper}>
				<table className={styles.table}>
					<thead>
						<tr>
							{columns.map((column) => (
								<th key={column}>{column}</th>
							))}
						</tr>
					</thead>
					<tbody>{rows.map(renderRow)}</tbody>
				</table>
			</div>
		</>
	);
}

function Select({ label, value, options, onChange }) {
	return (
		<label className={styles.field}>
			<span>{label}</span>
			<select value={value} onChange={(event) => onChange(event.target.value)}>
				<option value="">All</option>
				{options.map((option) => (
					<option key={option} value={option}>
						{option}
					</option>
				))}
			</select>
		</label>
	);
}

function TextField({ label, value, placeholder, onChange }) {
	return (
		<label className={styles.field}>
			<span>{label}</span>
			<input type="search" value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
		</label>
	);
}

export default function DependencyInventory({ src = '/dependency-inventory/inventory.json' }) {
	const url = useBaseUrl(src);
	const [data, setData] = useState(null);
	const [error, setError] = useState(null);
	const [state, update] = useQueryState();

	useEffect(() => {
		fetch(url)
			.then((res) => {
				if (!res.ok) throw new Error(`Failed to load ${url} (${res.status})`);
				return res.json();
			})
			.then(setData)
			.catch((err) => setError(err.message));
	}, [url]);

	const runtimeRows = useMemo(() => {
		if (!data) return [];
		const groups = new Map();
		data.repos.forEach((repo, repoIndex) => {
			for (const runtime of repo.runtimes) {
				const key = `${runtime.type}\u0000${runtime.name}\u0000${runtime.version}`;
				const group = groups.get(key) ?? { ...runtime, occurrences: [] };
				group.occurrences.push([repoIndex, ...runtime.paths]);
				groups.set(key, group);
			}
		});
		return [...groups.values()].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name) || compareVersionStrings(a.version, b.version));
	}, [data]);

	const repoMatcher = useMemo(() => {
		const needle = state.repo.trim().toLowerCase();
		if (!data || !needle) return null;
		return new Set(data.repos.map((repo, index) => (repo.name.toLowerCase().includes(needle) ? index : -1)).filter((index) => index >= 0));
	}, [data, state.repo]);

	const results = useMemo(() => {
		if (!data) return { rows: [], total: 0 };
		const needle = state.q.trim().toLowerCase();
		const matchesVersion = compileRange(state.v);
		const keepRepo = (occurrence) => !repoMatcher || repoMatcher.has(occurrence[0]);
		const rows = [];

		if (state.tab === 'packages') {
			for (const pkg of data.packages) {
				if (state.type && pkg.type !== state.type) continue;
				if (needle && !pkg.name.toLowerCase().includes(needle)) continue;
				for (const [version, occurrences] of Object.entries(pkg.versions)) {
					const filtered = occurrences.filter(keepRepo);
					if (filtered.length > 0 && matchesVersion(version)) rows.push({ key: `${pkg.type}:${pkg.name}@${version}`, pkg, version, occurrences: filtered });
				}
			}
			if (needle) rows.sort((a, b) => (b.pkg.name.toLowerCase() === needle) - (a.pkg.name.toLowerCase() === needle));
		} else if (state.tab === 'runtimes') {
			for (const runtime of runtimeRows) {
				if (state.type && runtime.type !== state.type) continue;
				if (needle && !`${runtime.name} ${runtime.version}`.toLowerCase().includes(needle)) continue;
				const filtered = runtime.occurrences.filter(keepRepo);
				if (filtered.length > 0 && matchesVersion(runtime.version)) rows.push({ key: `${runtime.type}:${runtime.name}@${runtime.version}`, runtime, occurrences: filtered });
			}
		} else {
			data.repos.forEach((repo, index) => {
				if (repoMatcher && !repoMatcher.has(index)) return;
				if (needle && !`${repo.name} ${repo.languages.join(' ')}`.toLowerCase().includes(needle)) return;
				rows.push({ key: repo.name, repo });
			});
		}
		return { rows: rows.slice(0, MAX_ROWS), total: rows.length };
	}, [data, state, runtimeRows, repoMatcher]);

	if (error) return <div className="alert alert--danger">{error}</div>;
	if (!data) return <p className={styles.muted}>Loading inventory…</p>;

	const failed = data.repos.filter((repo) => repo.error).length;
	const packageTypes = [...new Set(data.packages.map((pkg) => pkg.type))].sort();
	const runtimeTypes = [...new Set(runtimeRows.map((runtime) => runtime.type))].sort();

	return (
		<div className={styles.inventory}>
			<p className={styles.muted}>
				Generated {new Date(data.generatedAt).toLocaleString('en-GB')} from {data.repos.length} repositories
				{failed > 0 && ` (${failed} failed to scan)`}
				{data.source?.runUrl && (
					<>
						{' · '}
						<a href={data.source.runUrl}>workflow run</a>
					</>
				)}
				{' · '}
				<a href={url} download="inventory.json">
					download JSON
				</a>
			</p>

			<div className={styles.tabs} role="tablist">
				{TABS.map(([id, label]) => (
					<button key={id} type="button" role="tab" aria-selected={state.tab === id} className={state.tab === id ? styles.activeTab : styles.tab} onClick={() => update({ tab: id, type: '' })}>
						{label}
					</button>
				))}
			</div>

			<div className={styles.filters}>
				{state.tab !== 'repos' && (
					<>
						<TextField label={state.tab === 'packages' ? 'Package' : 'Name'} value={state.q} placeholder={state.tab === 'packages' ? 'e.g. axios' : 'e.g. node, nodejs18.x'} onChange={(q) => update({ q })} />
						<TextField label="Version" value={state.v} placeholder="e.g. <1.8.2, ^4.17, 18.x, alpine" onChange={(v) => update({ v })} />
						<Select label="Type" value={state.type} options={state.tab === 'packages' ? packageTypes : runtimeTypes} onChange={(type) => update({ type })} />
					</>
				)}
				{state.tab === 'repos' && <TextField label="Search" value={state.q} placeholder="Repository or language" onChange={(q) => update({ q })} />}
				<TextField label="Repository" value={state.repo} placeholder="e.g. cvs-svc" onChange={(repo) => update({ repo })} />
			</div>

			{state.tab === 'packages' && (
				<Results
					{...results}
					columns={['Package', 'Type', 'Version', 'Repositories']}
					renderRow={({ key, pkg, version, occurrences }) => (
						<tr key={key}>
							<td>
								<code>{pkg.name}</code>
							</td>
							<td>{pkg.type}</td>
							<td>
								<code>{version}</code>
							</td>
							<td>
								<RepoList occurrences={occurrences} repos={data.repos} paths={data.paths} />
							</td>
						</tr>
					)}
				/>
			)}

			{state.tab === 'runtimes' && (
				<Results
					{...results}
					columns={['Type', 'Name', 'Version', 'Repositories']}
					renderRow={({ key, runtime, occurrences }) => (
						<tr key={key}>
							<td>{runtime.type}</td>
							<td>
								<code>{runtime.name}</code>
							</td>
							<td>
								<code>{runtime.version}</code>
							</td>
							<td>
								<RepoList occurrences={occurrences} repos={data.repos} />
							</td>
						</tr>
					)}
				/>
			)}

			{state.tab === 'repos' && (
				<Results
					{...results}
					columns={['Repository', 'Languages', 'Runtimes', 'Packages', 'Last push', 'Status']}
					renderRow={({ key, repo }) => (
						<tr key={key}>
							<td>
								<a href={repo.url ?? undefined} target="_blank" rel="noreferrer">
									{repo.name}
								</a>
								{repo.commit && <div className={styles.muted}>{repo.commit.slice(0, 7)}</div>}
							</td>
							<td>{repo.languages.slice(0, 4).join(', ')}</td>
							<td>
								{repo.runtimes
									.filter((runtime) => ['runtime', 'lambda'].includes(runtime.type))
									.map((runtime) => (
										<code key={`${runtime.name}@${runtime.version}`} className={styles.pill}>
											{runtime.name === 'aws-lambda' ? runtime.version : `${runtime.name} ${runtime.version}`}
										</code>
									))}
							</td>
							<td>{repo.packageCount}</td>
							<td>{repo.pushedAt ? new Date(repo.pushedAt).toLocaleDateString('en-GB') : '—'}</td>
							<td>{repo.error ? <span className={styles.error}>{repo.error}</span> : '✔'}</td>
						</tr>
					)}
				/>
			)}
		</div>
	);
}
