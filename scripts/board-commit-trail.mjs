#!/usr/bin/env node
/**
 * The commit trail of the Linear copy (plan T3b): set `commits` on every task the copy made (`linearId` set). Rules:
 * `scripts/lib/board-copy/commits.mjs`.
 *
 *   node scripts/board-commit-trail.mjs --workspace <repo root> [--apply] [--clone <repo>=<path>]...
 *
 * Reads GitHub with the read token in `GITHUB_TOKEN` (pull requests and, for a repository without `--clone`, the
 * commits of its default branch, 100 a page). `--clone pollen=../pollen` reads that repository's commits from a local
 * clone instead (`origin/<default branch>`: fetch it first). Without `--apply` this is the dry run: it reads
 * everything, prints counts and writes nothing. It can run again at any time; it changes only `commits`.
 *
 * Prints counts only: no title, text, message or address. Exit 0 ok, 1 failed, 2 usage.
 */

import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { GITHUB_ORG, SCAN_REPOS, applyTrail, idMatcher, nextLink, readMergeShas, scanCommits } from './lib/board-copy/commits.mjs';
import { readExisting } from './lib/board-copy/copy.mjs';
import { FileTasksAdapter } from './lib/tasks/file.mjs';

function usage(message) {
	if (message) process.stderr.write(`${message}\n`);
	process.stderr.write('usage: board-commit-trail.mjs --workspace <dir> [--apply] [--clone <repo>=<path>]...\n');
	process.exit(2);
}

const args = process.argv.slice(2);
let workspace;
let apply = false;
const clones = new Map();
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === '--apply') apply = true;
	else if (a === '--workspace' && args[i + 1]) workspace = resolve(args[++i]);
	else if (a === '--clone' && /^[^=]+=.+$/.test(args[i + 1] ?? '')) {
		const [repo, path] = args[++i].split(/=(.*)/s);
		if (!SCAN_REPOS.includes(repo)) usage(`--clone: ${repo} is not one of ${SCAN_REPOS.join(', ')}`);
		clones.set(repo, resolve(path));
	} else usage(`unknown argument "${a}"`);
}
if (!workspace) usage('--workspace is required');
const token = process.env.GITHUB_TOKEN;
if (!token) usage('GITHUB_TOKEN is not set');

const API = process.env.BOARD_TRAIL_API ?? 'https://api.github.com'; // tests point this at a local server
let calls = 0;
async function gh(url) {
	calls++;
	const res = await fetch(url.startsWith('http') ? url : `${API}${url}`, {
		headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
	});
	if (res.status === 404) return { status: 404, body: null, link: null };
	if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${new URL(url, API).pathname}`);
	let body;
	try {
		body = await res.json();
	} catch {
		throw new Error(`GitHub answered ${res.status} with a body that is not JSON for ${new URL(url, API).pathname}`);
	}
	return { status: res.status, body, link: res.headers.get('link') };
}

async function getPull(repo, number) {
	const r = await gh(`/repos/${GITHUB_ORG}/${encodeURIComponent(repo)}/pulls/${number}`);
	return r.body ? { merged: r.body.merged === true, mergeSha: r.body.merge_commit_sha } : null;
}

async function defaultBranch(repo) {
	const r = await gh(`/repos/${GITHUB_ORG}/${encodeURIComponent(repo)}`);
	if (!r.body?.default_branch) throw new Error(`${repo}: no default branch (not found or no access)`);
	return r.body.default_branch;
}

async function commitsByApi(repo, branch) {
	const out = [];
	let url = `/repos/${GITHUB_ORG}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=100`;
	while (url) {
		const r = await gh(url);
		for (const c of r.body ?? []) out.push({ repo, sha: c.sha, message: c.commit?.message ?? '' });
		url = nextLink(r.link);
	}
	return out;
}

function commitsByClone(repo, path, branch) {
	const raw = execFileSync('git', ['-C', path, '-c', 'log.showSignature=false', 'log', '--no-show-signature', `origin/${branch}`, '--format=%H%x00%B%x1e'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
	return raw
		.split('\x1e')
		.map((r) => r.replace(/^\n/, ''))
		.filter(Boolean)
		.map((r) => {
			const [sha, message] = r.split('\x00');
			return { repo, sha, message: message ?? '' };
		});
}

try {
	const teamDir = join(workspace, 'team');
	const existing = await readExisting(teamDir);
	const owners = [...existing.byOwner.keys()].sort();
	const adapter = new FileTasksAdapter(teamDir);
	const tasks = [];
	for (const owner of owners) {
		for (const path of [adapter._todoPath(owner), adapter._donePath(owner)]) tasks.push(...(await adapter._readStrict(path)).items.filter((t) => typeof t?.linearId === 'string'));
	}
	process.stdout.write(`copied tasks: ${tasks.length} with ${owners.length} owner(s)\n`);
	if (!tasks.length) {
		process.stdout.write('nothing to do: no task carries a linearId (run the Linear copy first)\n');
		process.exit(0);
	}

	const { byPr, counts } = await readMergeShas(tasks, getPull);
	process.stdout.write(`pull requests: ${counts.prs} merged in Linear; merge commit found ${counts.found}, not merged on GitHub ${counts.notMerged}, not found ${counts.missing}\n`);

	const match = idMatcher(tasks.map((t) => t.linearId));
	const commits = [];
	for (const repo of SCAN_REPOS) {
		const branch = await defaultBranch(repo);
		const list = clones.has(repo) ? commitsByClone(repo, clones.get(repo), branch) : await commitsByApi(repo, branch);
		const named = list.filter((c) => match(c.message).size).length;
		process.stdout.write(`scan ${repo} (${branch}, ${clones.has(repo) ? 'local clone' : 'API'}): ${list.length} commit(s), ${named} name a copied issue\n`);
		commits.push(...list);
	}
	const byId = scanCommits(commits, match);

	const result = await applyTrail(owners, { adapter, byPr, byId, dryRun: !apply });
	process.stdout.write(`trail: ${result.withCommits} of ${result.tasks} task(s) get commits (linear ${result.linear}, scan ${result.scan}); ${result.changed} task(s) change\n`);
	process.stdout.write(`GitHub calls: ${calls}\n`);
	process.stdout.write(apply ? `applied: ${result.owners} owner file pair(s) checked\n` : 'dry run: nothing written (add --apply to write)\n');
} catch (err) {
	process.stderr.write(`failed: ${err.code ?? ''} ${err.message}\n`);
	process.exit(1);
}
