<script lang="ts">
import { api, ApiError } from '../lib/api.js';
import { router } from '../lib/router.svelte.js';
import {
	SPRINT_DAY_CHOICES,
	ageLabel,
	parseSprintFilter,
	personLabel,
	shortDate,
	sprintApiQuery,
	sprintHash,
	visibleRows,
	type SprintFilter,
	type SprintItem,
	type SprintView,
} from '../lib/sprint.js';

let view = $state<SprintView | null>(null);
let error = $state<string | null>(null);
let loading = $state(false);
// The query that produced `view`: after a filter change the old view stays in memory until the new one arrives,
// but it is drawn only while it still matches the filter.
let viewQuery = $state<string | null>(null);
// Request counter: only the latest request may write the page, so a late answer to an older query (even the same
// query, after A -> B -> A) never overwrites it, and its `finally` never turns `loading` off early.
let seq = 0;

const filter = $derived(parseSprintFilter(router.query));
const apiQuery = $derived(sprintApiQuery(filter));
const current = $derived(view !== null && viewQuery === apiQuery ? view : null);
const rows = $derived(current ? visibleRows(current, filter) : []);
// A link may carry any window from 1 to 90 days; show it in the selector too.
const dayChoices = $derived(
	[...new Set<number>([...SPRINT_DAY_CHOICES, filter.days ?? view?.days ?? 14])].sort((a, b) => a - b),
);

$effect(() => {
	const q = apiQuery;
	const id = ++seq;
	loading = true;
	error = null;
	api
		.sprint(q)
		.then((v) => {
			if (id !== seq) return;
			view = v;
			viewQuery = q;
		})
		.catch((e) => {
			if (id !== seq) return; // an older request; the latest one owns the page
			view = null;
			viewQuery = null;
			error =
				e instanceof ApiError && e.status === 501
					? 'The board is not set up on this dashboard.'
					: e instanceof Error
						? e.message
						: String(e);
		})
		.finally(() => {
			if (id === seq) loading = false;
		});
});

function go(next: Partial<SprintFilter>) {
	router.navigate(sprintHash({ ...filter, ...next }));
}

function only(person: string) {
	go({ people: [person] });
}

const sections: { key: 'active' | 'waiting' | 'done'; label: string }[] = [
	{ key: 'active', label: 'Active' },
	{ key: 'waiting', label: 'Waiting' },
	{ key: 'done', label: 'Done' },
];

function meta(item: SprintItem, section: string): string {
	const parts: string[] = [];
	if (item.kind === 'issue' && item.status && section !== 'done') parts.push(item.status);
	if (item.kind === 'todo') parts.push('todo');
	if (item.priority) parts.push(item.priority);
	if (item.project) parts.push(item.project);
	parts.push(section === 'done' ? `done ${shortDate(item.doneAt)}` : ageLabel(item));
	return parts.join(' · ');
}
</script>

<div class="sprint">
	<header class="head">
		<div>
			<h1>Sprint</h1>
			{#if current}
				<p class="sub">
					Done in the last {current.days} days. Stuck: active and unchanged {current.stuckDays}+ days, or waiting more than
					{current.blockedDays} days.
				</p>
			{/if}
		</div>
		{#if current}
			<div class="totals" aria-label="Totals">
				<span><b>{current.totals.active}</b> active</span>
				<span><b>{current.totals.waiting}</b> waiting</span>
				<span><b>{current.totals.done}</b> done</span>
				<span class="stuck-total"><b>{current.totals.stuck}</b> stuck</span>
			</div>
		{/if}
	</header>

	<div class="controls no-print">
		<label>
			Window
			<select value={String(filter.days ?? view?.days ?? 14)} onchange={(e) => go({ days: Number(e.currentTarget.value) })}>
				{#each dayChoices as d}
					<option value={String(d)}>{d} days</option>
				{/each}
			</select>
		</label>
		<label class="check">
			<input type="checkbox" checked={filter.stuckOnly} onchange={(e) => go({ stuckOnly: e.currentTarget.checked })} />
			Stuck only
		</label>
		{#if filter.people.length > 0}
			<span class="people">
				Showing {filter.people.map(personLabel).join(', ')}
				<button type="button" class="link" onclick={() => go({ people: [] })}>everyone</button>
			</span>
		{/if}
		<button type="button" class="link" onclick={() => window.print()}>Print</button>
	</div>

	{#if error}
		<p class="error">{error}</p>
	{:else if !current}
		<p class="muted">{loading || view ? 'Loading…' : ''}</p>
	{:else if rows.length === 0}
		<p class="muted">{filter.stuckOnly ? 'Nothing is stuck.' : 'Nothing active, waiting or done in this window.'}</p>
	{:else}
		{#each rows as row (row.person)}
			<section class="row" class:agent={row.type === 'ai'}>
				<div class="row-head">
					<h2>
						{#if row.member}
							<a href={`#/member/${encodeURIComponent(row.person)}`}>{row.person}</a>
						{:else}
							{personLabel(row.person)}
						{/if}
					</h2>
					{#if row.title}<span class="title">{row.title}</span>{/if}
					{#if row.type === 'ai'}<span class="tag">agent</span>{/if}
					{#if !row.member && !row.unassigned}<span class="tag">not a member</span>{/if}
					<span class="counts">
						{row.counts.active} active · {row.counts.waiting} waiting · {row.counts.done} done
						{#if row.counts.stuck > 0}· <span class="stuck-count">{row.counts.stuck} stuck</span>{/if}
					</span>
					{#if filter.people.length !== 1 || filter.people[0] !== row.person}
						<button type="button" class="link no-print" onclick={() => only(row.person)}>only</button>
					{/if}
				</div>
				<div class="cols">
					{#each sections as s}
						{@const items = row[s.key]}
						{#if !(filter.stuckOnly && s.key === 'done')}
							<div class="col">
								<h3>{s.label} <span class="n">{items.length}</span></h3>
								{#if items.length === 0}
									<p class="muted small">–</p>
								{:else}
									<ul>
										{#each items as item (item.kind + item.id)}
											<li class:stuck={item.stuck}>
												<div class="item-title">
													{#if item.kind === 'issue'}<span class="key">{item.id}</span>{/if}
													{item.title}
												</div>
												<div class="item-meta">
													{meta(item, s.key)}
													{#if item.stuck && item.stuckReason}<span class="why">stuck: {item.stuckReason}</span>{/if}
												</div>
												{#if item.waitingOn && item.waitingOn.length > 0}
													<div class="item-meta">waiting on {item.waitingOn.join(', ')}</div>
												{/if}
												{#if item.note}<div class="item-note">{item.note}</div>{/if}
											</li>
										{/each}
									</ul>
								{/if}
							</div>
						{/if}
					{/each}
				</div>
				{#if row.member && !row.keepsTodos && row.type === 'ai'}
					<p class="muted small">No todo list found for this agent.</p>
				{/if}
			</section>
		{/each}
		<p class="muted small">
			Read-only. Generated {current.generatedAt.slice(0, 16).replace('T', ' ')} UTC. Todos show their age since they were
			created ("open"), and are never marked stuck until the task tools record a change date.
		</p>
	{/if}
</div>

<style>
	.sprint { display: flex; flex-direction: column; gap: 1rem; }
	.head { display: flex; justify-content: space-between; align-items: flex-end; gap: 1rem; flex-wrap: wrap; }
	h1 { margin: 0; font-size: 1.5rem; }
	.sub { margin: 0.25rem 0 0; color: var(--text-muted); font-size: 0.85rem; }
	.totals { display: flex; gap: 1rem; font-size: 0.9rem; color: var(--text-muted); flex-wrap: wrap; }
	.totals b { color: var(--text); font-size: 1.1rem; }
	.stuck-total b, .stuck-count { color: var(--danger); }
	.controls { display: flex; gap: 1rem; align-items: center; flex-wrap: wrap; font-size: 0.875rem; }
	.controls select { margin-left: 0.25rem; }
	.check { display: flex; gap: 0.35rem; align-items: center; }
	.people { color: var(--text-muted); }
	.link {
		background: none;
		border: none;
		padding: 0;
		color: var(--primary);
		cursor: pointer;
		font: inherit;
	}
	.link:hover { text-decoration: underline; }
	.row {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 0.75rem 1rem;
		break-inside: avoid;
	}
	.row-head { display: flex; align-items: baseline; gap: 0.6rem; flex-wrap: wrap; }
	.row-head h2 { margin: 0; font-size: 1.05rem; }
	.title { color: var(--text-muted); font-size: 0.85rem; }
	.tag {
		font-size: 0.7rem;
		padding: 0.05rem 0.4rem;
		border-radius: 999px;
		border: 1px solid var(--border);
		color: var(--text-muted);
	}
	.counts { color: var(--text-muted); font-size: 0.8rem; margin-left: auto; }
	.cols { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; margin-top: 0.5rem; }
	.col h3 { margin: 0 0 0.35rem; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); }
	.n { font-weight: 400; }
	ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.4rem; }
	li { border-left: 3px solid var(--border); padding: 0.15rem 0 0.15rem 0.5rem; min-width: 0; }
	li.stuck { border-left-color: var(--danger); }
	.item-title { font-size: 0.875rem; overflow-wrap: anywhere; }
	.key { font-family: var(--font-mono, monospace); font-size: 0.75rem; color: var(--text-muted); margin-right: 0.25rem; }
	.item-meta { font-size: 0.75rem; color: var(--text-muted); }
	.why { color: var(--danger); margin-left: 0.4rem; }
	.item-note { font-size: 0.75rem; color: var(--text-light); overflow-wrap: anywhere; }
	.muted { color: var(--text-muted); }
	.small { font-size: 0.75rem; margin: 0; }
	.error { color: var(--danger); }
	@media (max-width: 760px) {
		.cols { grid-template-columns: minmax(0, 1fr); }
		.counts { margin-left: 0; width: 100%; }
	}
	@media print {
		.no-print { display: none !important; }
		.row { border-color: #999; box-shadow: none; }
		.cols { grid-template-columns: repeat(3, minmax(0, 1fr)); }
	}
</style>
