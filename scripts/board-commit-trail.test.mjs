// Plan T3b (docs/teamos-tasks-board-replan, T3b row): the commit trail of the Linear copy. Made-up tasks, pull
// requests and commits only: no Linear text, name or address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTrail, idMatcher, mergedPrsOf, nextLink, readMergeShas, scanCommits, trailOf } from './lib/board-copy/commits.mjs';
import { FileTasksAdapter, UNASSIGNED } from './lib/tasks/file.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'board-commit-trail.mjs');
const sha = (n) => String(n).padStart(40, 'a').slice(-40).replace(/[^0-9a-f]/g, 'b');
const pr = (repo, number, state = 'merged') => ({ url: `https://github.com/PollenSense/${repo}/pull/${number}`, repo, number, state });

test('id matcher: whole tokens, any case, only copied ids', () => {
	const m = idMatcher(['PSE-10', 'REV-2']);
	assert.deepEqual([...m('Fix pse-10 and PSE-101')], ['PSE-10']);
	assert.deepEqual([...m('XPSE-10 and PSE-101 and 1PSE-10')], [], 'not inside a longer token');
	assert.deepEqual([...m('Merge pull request #7 from PollenSense/rev-2-video')], ['REV-2']);
	assert.deepEqual([...m('rev-3 is not copied; PSE-1 neither')], []);
	assert.deepEqual([...m('PSE-10, PSE-10 twice')], ['PSE-10']);
	assert.deepEqual([...idMatcher([])('PSE-10')], []);
});

test('merged pull requests only, inside the org', () => {
	const t = { prs: [pr('pollen', 1), pr('pollen', 2, 'closed'), { ...pr('x', 3), url: 'https://github.com/other/x/pull/3' }, { repo: 'pollen', number: '4', state: 'merged' }] };
	assert.deepEqual(mergedPrsOf(t), [{ repo: 'pollen', number: 1 }]);
	const lower = { prs: [{ url: 'https://github.com/pollensense/allergenkit/pull/5', repo: 'allergenkit', number: 5, state: 'merged' }] };
	assert.deepEqual(mergedPrsOf(lower), [{ repo: 'AllergenKit', number: 5 }], 'owner and repo in another case');
	assert.deepEqual(mergedPrsOf({}), []);
});

test('merge shas: each pull request read once; not merged and not found counted', async () => {
	const seen = [];
	const pulls = { 'pollen#1': { merged: true, mergeSha: sha(1) }, 'pollen#2': { merged: false, mergeSha: sha(2) }, 'pollen#5': { merged: true, mergeSha: 'short' } };
	const { byPr, counts } = await readMergeShas([{ prs: [pr('pollen', 1), pr('pollen', 2)] }, { prs: [pr('pollen', 1), pr('pollen', 3), pr('pollen', 5)] }], async (repo, n) => {
		seen.push(`${repo}#${n}`);
		return pulls[`${repo}#${n}`] ?? null;
	});
	assert.deepEqual(seen.sort(), ['pollen#1', 'pollen#2', 'pollen#3', 'pollen#5']);
	assert.deepEqual(counts, { prs: 4, found: 1, notMerged: 2, missing: 1 });
	assert.equal(byPr.get('pollen#1'), sha(1));
});

test('trail: linear first in prs order, scan after, one entry per repo+sha', () => {
	const byPr = new Map([['pollen#1', sha(1)], ['allergenkit#2', sha(2)]]);
	const byId = scanCommits(
		[
			{ repo: 'pollen', sha: sha(1), message: 'Merge pull request #1 from PollenSense/pse-7-x' },
			{ repo: 'pollen', sha: sha(3), message: 'PSE-7 follow-up' },
			{ repo: 'particlehunter-backend', sha: sha(1), message: 'PSE-7 same sha, other repo' },
			{ repo: 'pollen', sha: 'nope', message: 'PSE-7 bad sha' },
		],
		idMatcher(['PSE-7']),
	);
	assert.deepEqual(trailOf({ linearId: 'PSE-7', prs: [pr('AllergenKit', 2), pr('pollen', 1)] }, { byPr, byId }), [
		{ repo: 'AllergenKit', sha: sha(2), foundBy: 'linear' },
		{ repo: 'pollen', sha: sha(1), foundBy: 'linear' },
		{ repo: 'pollen', sha: sha(3), foundBy: 'scan' },
		{ repo: 'particlehunter-backend', sha: sha(1), foundBy: 'scan' },
	]);
	assert.deepEqual(trailOf({ linearId: 'PSE-8' }, { byPr, byId }), []);
	// Linear's spelling of the repo in another case: the merge commit is listed once, as linear.
	const byPr2 = new Map([['allergenkit#2', sha(2)]]);
	const byId2 = scanCommits([{ repo: 'AllergenKit', sha: sha(2), message: 'Merge pull request #2 from PollenSense/pse-7' }], idMatcher(['PSE-7']));
	assert.deepEqual(trailOf({ linearId: 'PSE-7', prs: [{ url: 'https://github.com/PollenSense/allergenkit/pull/2', repo: 'allergenkit', number: 2, state: 'merged' }] }, { byPr: byPr2, byId: byId2 }), [
		{ repo: 'AllergenKit', sha: sha(2), foundBy: 'linear' },
	]);
	// Scanned commits come in a fixed order whatever order the source gave.
	const mixed = [
		{ repo: 'AllergenKit', sha: sha(9), message: 'PSE-7' },
		{ repo: 'pollen', sha: sha(6), message: 'PSE-7' },
		{ repo: 'pollen', sha: sha(4), message: 'PSE-7' },
	];
	const order = (list) => trailOf({ linearId: 'PSE-7' }, { byPr: new Map(), byId: scanCommits(list, idMatcher(['PSE-7'])) }).map((c) => `${c.repo}:${c.sha.slice(-1)}`);
	assert.deepEqual(order(mixed), ['pollen:4', 'pollen:6', 'AllergenKit:9']);
	assert.deepEqual(order([...mixed].reverse()), order(mixed));
});

test('next link from a GitHub Link header', () => {
	assert.equal(nextLink('<https://x/a?page=2>; rel="next", <https://x/a?page=9>; rel="last"'), 'https://x/a?page=2');
	assert.equal(nextLink('<https://x/a?page=1>; rel="prev"'), null);
	assert.equal(nextLink(null), null);
});

function team() {
	const root = mkdtempSync(join(tmpdir(), 'trail-'));
	const teamDir = join(root, 'team');
	const write = (rel, items) => {
		mkdirSync(dirname(join(teamDir, rel)), { recursive: true });
		writeFileSync(join(teamDir, rel), JSON.stringify({ items }));
	};
	write('members/alice/todo.json', [
		{ id: 't-1', title: 'Made-up one', priority: 'later', linearId: 'PSE-1', prs: [pr('pollen', 1)] },
		{ id: 't-own', title: 'Own task, not copied', priority: 'later', notes: 'mentions PSE-1' },
	]);
	write('members/alice/todo-done.json', [{ id: 't-2', title: 'Made-up two', priority: 'later', stage: 'done', linearId: 'PSE-2', commits: [{ repo: 'pollen', sha: sha(99), foundBy: 'scan' }] }]);
	write('tasks/unassigned.json', [{ id: 't-3', title: 'Made-up three', priority: 'later', linearId: 'PSE-3', prs: [pr('AllergenKit', 4)] }]);
	return { root, teamDir, read: (rel) => JSON.parse(readFileSync(join(teamDir, rel), 'utf8')).items, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('apply: sets and clears only commits on copied tasks; a second run changes nothing; dry run writes nothing', async () => {
	const s = team();
	try {
		const adapter = new FileTasksAdapter(s.teamDir);
		const byPr = new Map([['pollen#1', sha(1)]]);
		const byId = scanCommits([{ repo: 'AllergenKit', sha: sha(5), message: 'pse-3 done' }], idMatcher(['PSE-1', 'PSE-2', 'PSE-3']));
		const owners = ['alice', UNASSIGNED];
		const before = readFileSync(join(s.teamDir, 'members/alice/todo.json'), 'utf8');
		const dry = await applyTrail(owners, { adapter, byPr, byId, dryRun: true });
		assert.deepEqual(dry, { owners: 2, tasks: 3, withCommits: 2, changed: 3, linear: 1, scan: 1 });
		assert.equal(readFileSync(join(s.teamDir, 'members/alice/todo.json'), 'utf8'), before);

		const first = await applyTrail(owners, { adapter, byPr, byId });
		assert.equal(first.changed, 3);
		const open = s.read('members/alice/todo.json');
		const without = (t) => {
			const { commits, ...rest } = t;
			return rest;
		};
		assert.deepEqual(open.map(without), JSON.parse(before).items.map(without), 'only commits changes');
		assert.deepEqual(open[0].commits, [{ repo: 'pollen', sha: sha(1), foundBy: 'linear' }]);
		assert.equal(open[1].commits, undefined, 'a task without linearId is never touched');
		assert.equal(open[0].title, 'Made-up one');
		assert.equal(s.read('members/alice/todo-done.json')[0].commits, undefined, 'a stale trail is cleared');
		assert.deepEqual(s.read('tasks/unassigned.json')[0].commits, [{ repo: 'AllergenKit', sha: sha(5), foundBy: 'scan' }]);

		const again = await applyTrail(owners, { adapter, byPr, byId });
		assert.equal(again.changed, 0);
	} finally {
		s.cleanup();
	}
});

/** A made-up GitHub: two pulls, four repos (two commit pages for AllergenKit); counts every request. */
function fakeGitHub() {
	const hits = [];
	const server = createServer((req, res) => {
		hits.push(req.url);
		const url = new URL(req.url, 'http://x');
		const send = (status, body, link) => {
			res.writeHead(status, { 'content-type': 'application/json', ...(link ? { link } : {}) });
			res.end(JSON.stringify(body));
		};
		if (req.headers.authorization !== 'Bearer made-up-token') return send(401, {});
		let m;
		if ((m = url.pathname.match(/^\/repos\/PollenSense\/([^/]+)\/pulls\/(\d+)$/))) {
			if (m[1] === 'pollen' && m[2] === '1') return send(200, { merged: true, merge_commit_sha: sha(1) });
			return send(404, {});
		}
		if ((m = url.pathname.match(/^\/repos\/PollenSense\/([^/]+)$/))) return send(200, { default_branch: 'main' });
		if ((m = url.pathname.match(/^\/repos\/PollenSense\/([^/]+)\/commits$/))) {
			if (m[1] !== 'AllergenKit') return send(200, []);
			if (url.searchParams.get('page') !== '2') return send(200, [{ sha: sha(7), commit: { message: 'unrelated' } }], `<http://${req.headers.host}/repos/PollenSense/AllergenKit/commits?sha=main&per_page=100&page=2>; rel="next"`);
			return send(200, [{ sha: sha(8), commit: { message: 'Fix PSE-3' } }]);
		}
		send(404, {});
	});
	return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, hits, api: `http://127.0.0.1:${server.address().port}` })));
}

function run(args, env) {
	return new Promise((ok) => {
		const p = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env } });
		let out = '';
		let err = '';
		p.stdout.on('data', (d) => (out += d));
		p.stderr.on('data', (d) => (err += d));
		p.on('close', (code) => ok({ code, out, err }));
	});
}

test('CLI: dry run then apply, pollen from a local clone, the rest by API with paging', async () => {
	const s = team();
	const gh = await fakeGitHub();
	try {
		// A local "pollen" with origin/main holding one commit that names PSE-2.
		const origin = join(s.root, 'origin');
		const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...a], { encoding: 'utf8' });
		mkdirSync(origin);
		git(origin, 'init', '-q');
		git(origin, 'commit', '-q', '--allow-empty', '-m', 'Merge pull request #9 from PollenSense/pse-2-thing\n\nbody line');
		const head = git(origin, 'rev-parse', 'HEAD').trim();
		git(origin, 'commit', '-q', '--allow-empty', '-m', 'Unrelated subject\n\nThe body names PSE-1.');
		const second = git(origin, 'rev-parse', 'HEAD').trim();
		git(origin, 'config', 'log.showSignature', 'true'); // must not change what the script reads
		execFileSync('git', ['clone', '-q', origin, join(s.root, 'clone')]);

		const env = { GITHUB_TOKEN: 'made-up-token', BOARD_TRAIL_API: gh.api };
		const args = ['--workspace', s.root, '--clone', `pollen=${join(s.root, 'clone')}`];
		const dry = await run(args, env);
		assert.equal(dry.code, 0, dry.err);
		assert.match(dry.out, /copied tasks: 3 with 2 owner\(s\)/);
		assert.match(dry.out, /pull requests: 2 merged in Linear; merge commit found 1, not merged on GitHub 0, not found 1/);
		assert.match(dry.out, /scan pollen \(main, local clone\): 2 commit\(s\), 2 name a copied issue/);
		assert.match(dry.out, /scan AllergenKit \(main, API\): 2 commit\(s\), 1 name a copied issue/);
		assert.match(dry.out, /trail: 3 of 3 task\(s\) get commits \(linear 1, scan 3\); 3 task\(s\) change/);
		assert.match(dry.out, /dry run: nothing written/);
		assert.ok(!gh.hits.some((h) => h.startsWith('/repos/PollenSense/pollen/commits')), 'pollen is read from the clone');
		assert.equal(s.read('members/alice/todo.json')[0].commits, undefined);

		const done = await run([...args, '--apply'], env);
		assert.equal(done.code, 0, done.err);
		assert.deepEqual(s.read('members/alice/todo-done.json')[0].commits, [{ repo: 'pollen', sha: head, foundBy: 'scan' }]);
		assert.deepEqual(s.read('tasks/unassigned.json')[0].commits, [{ repo: 'AllergenKit', sha: sha(8), foundBy: 'scan' }]);
		assert.deepEqual(s.read('members/alice/todo.json')[0].commits, [
			{ repo: 'pollen', sha: sha(1), foundBy: 'linear' },
			{ repo: 'pollen', sha: second, foundBy: 'scan' },
		], 'an id in a commit body counts');
		assert.ok(!/PSE-|made-up|Made-up/.test(dry.out + dry.err + done.out + done.err), 'counts only, no token');

		const bad = await run(args, { ...env, GITHUB_TOKEN: 'wrong' });
		assert.equal(bad.code, 1);
		assert.match(bad.err, /GitHub answered 401/);
		assert.ok(!bad.err.includes('wrong'), 'the token is never printed');
		assert.equal((await run(['--workspace', s.root], { BOARD_TRAIL_API: gh.api })).code, 2, 'no token = usage');
		assert.equal((await run([...args, '--clone', 'other=/x'], env)).code, 2);
	} finally {
		gh.server.close();
		s.cleanup();
	}
});
