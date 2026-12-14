/**
 * The commit trail of copied Linear issues (plan T3b): for every task the Linear copy made (`linearId` set), the
 * commits that carry its work. Two sources, each marked on the commit:
 *
 * - `foundBy: 'linear'`: the merge commit of each pull request the task lists in `prs` as merged, read from GitHub.
 * - `foundBy: 'scan'`: commits on a repository's default branch whose message names the issue id (also in a merge
 *   message's branch name, `Merge pull request #12 from org/pse-1061-...`). Matching ignores case and only counts ids
 *   that are on a task, so text like `rev-2` matches only when REV-2 was copied.
 *
 * Each commit is `{ repo, sha, foundBy }`. The step writes only the `commits` field and can run again: every run
 * replaces the field from what it finds (a task with nothing found has no `commits`).
 *
 * Everything here is pure or takes its readers as arguments, so tests need no network and no git.
 */

export const GITHUB_ORG = 'PollenSense';
export const SCAN_REPOS = ['pollen', 'particlehunter-backend', 'particlehunter-frontend', 'AllergenKit'];

/**
 * A function from text to the set of known ids it names (upper case). `ids` are the copied `linearId`s.
 * An id counts only as a whole token: `PSE-10` does not match inside `PSE-101` or `XPSE-10`.
 */
export function idMatcher(ids) {
	const known = new Set([...ids].map((i) => i.toUpperCase()));
	const prefixes = [...new Set([...known].map((i) => i.replace(/-\d+$/, '')))].filter((p) => /^[A-Z][A-Z0-9]*$/.test(p));
	if (!prefixes.length) return () => new Set();
	const re = new RegExp(`(?<![A-Za-z0-9])(?:${prefixes.join('|')})-\\d+`, 'gi');
	return (text) => {
		const found = new Set();
		for (const m of String(text ?? '').matchAll(re)) {
			const id = m[0].toUpperCase();
			if (known.has(id)) found.add(id);
		}
		return found;
	};
}

/** The merged pull requests a task lists, as `{ repo, number }` (repo inside the org; others are skipped). */
export function mergedPrsOf(task) {
	const out = [];
	for (const pr of Array.isArray(task?.prs) ? task.prs : []) {
		if (pr?.state !== 'merged' || !Number.isInteger(pr.number) || typeof pr.repo !== 'string') continue;
		if (typeof pr.url === 'string' && !pr.url.toLowerCase().startsWith(`https://github.com/${GITHUB_ORG.toLowerCase()}/`)) continue;
		out.push({ repo: repoName(pr.repo), number: pr.number });
	}
	return out;
}

/**
 * Merge commits for every merged pull request of `tasks`. `getPull(repo, number)` resolves to
 * `{ merged, mergeSha }` or `null` (not found). Each pull request is read once. Returns
 * `{ byPr: Map<'repo#n', sha>, counts: { prs, found, notMerged, missing } }`.
 */
export async function readMergeShas(tasks, getPull) {
	const keys = new Map();
	for (const t of tasks) for (const pr of mergedPrsOf(t)) keys.set(prKey(pr.repo, pr.number), pr);
	const byPr = new Map();
	const counts = { prs: keys.size, found: 0, notMerged: 0, missing: 0 };
	for (const [key, { repo, number }] of [...keys].sort(([a], [b]) => a.localeCompare(b))) {
		const pull = await getPull(repo, number);
		if (!pull) counts.missing++;
		else if (!pull.merged || !isSha(pull.mergeSha)) counts.notMerged++;
		else {
			byPr.set(key, pull.mergeSha);
			counts.found++;
		}
	}
	return { byPr, counts };
}

/** `commits` = `[{ repo, sha, message }]`; returns Map<id, [{ repo, sha }]> for every known id a message names. */
export function scanCommits(commits, match) {
	const byId = new Map();
	for (const c of commits) {
		if (!isSha(c?.sha)) continue;
		for (const id of match(c.message)) {
			if (!byId.has(id)) byId.set(id, []);
			byId.get(id).push({ repo: c.repo, sha: c.sha });
		}
	}
	return byId;
}

/**
 * The trail of one task: its pull requests' merge commits (`linear`) first, in `prs` order, then scanned commits not
 * already listed (`scan`). The same repo + sha appears once; `linear` wins.
 */
export function trailOf(task, { byPr, byId }) {
	const out = [];
	const seen = new Set();
	const add = (repo, sha, foundBy) => {
		const key = `${repo.toLowerCase()}@${sha}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ repo, sha, foundBy });
	};
	for (const pr of mergedPrsOf(task)) {
		const sha = byPr.get(prKey(pr.repo, pr.number));
		if (sha) add(pr.repo, sha, 'linear');
	}
	// Scanned commits in a fixed order (repo as in SCAN_REPOS, then sha), so a clone and the API give the same field.
	const rank = (r) => (SCAN_REPOS.includes(r) ? SCAN_REPOS.indexOf(r) : SCAN_REPOS.length);
	const scanned = [...(byId.get(String(task.linearId).toUpperCase()) ?? [])].sort((a, b) => rank(a.repo) - rank(b.repo) || a.repo.localeCompare(b.repo) || a.sha.localeCompare(b.sha));
	for (const c of scanned) add(c.repo, c.sha, 'scan');
	return out;
}

/**
 * Set or clear `commits` on every copied task of `owners` (the owners holding copied tasks), one owner at a time
 * under the adapter's lock. Nothing else on a task changes; tasks without `linearId` are not touched. Returns counts:
 * `{ owners, tasks, withCommits, changed, linear, scan }`. A dry run (`dryRun: true`) reads strictly and counts
 * without writing.
 */
export async function applyTrail(owners, { adapter, byPr, byId, dryRun = false }) {
	const counts = { owners: 0, tasks: 0, withCommits: 0, changed: 0, linear: 0, scan: 0 };
	const visit = (items) => {
		for (const task of items) {
			if (typeof task?.linearId !== 'string') continue;
			counts.tasks++;
			const trail = trailOf(task, { byPr, byId });
			if (trail.length) counts.withCommits++;
			for (const c of trail) counts[c.foundBy]++;
			const before = JSON.stringify(task.commits ?? null);
			const after = JSON.stringify(trail.length ? trail : null);
			if (before === after) continue;
			counts.changed++;
			if (dryRun) continue;
			if (trail.length) task.commits = trail;
			else delete task.commits;
		}
	};
	for (const owner of owners) {
		counts.owners++;
		if (dryRun) {
			for (const path of [adapter._todoPath(owner), adapter._donePath(owner)]) visit((await adapter._readStrict(path)).items);
			continue;
		}
		await adapter._mutate(owner, ({ open, done }) => {
			visit(open);
			visit(done);
		});
	}
	return counts;
}

/** The `rel="next"` URL of a GitHub Link header, or null. */
export function nextLink(header) {
	for (const part of String(header ?? '').split(',')) {
		const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
		if (m) return m[1];
	}
	return null;
}

/** The scanned repositories' own spelling for a name Linear may write in another case; other names as they are. */
function repoName(name) {
	return SCAN_REPOS.find((r) => r.toLowerCase() === name.toLowerCase()) ?? name;
}

function prKey(repo, number) {
	return `${repo.toLowerCase()}#${number}`;
}

function isSha(s) {
	return typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);
}
