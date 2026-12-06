import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileMessagingAdapter } from './file.mjs';
import { inboxStatePath, readInboxState } from './inbox-state.mjs';
import { startFromStat, startOf, withLockSync } from './sync-lock.mjs';

// Review finding 6 of the inbox rework: inbox-state.json is read, changed and renamed by several processes (each
// member's MCP server delivering or holding mail, the dashboard releasing, pinning, skipping). Without a lock a
// concurrent hold and release can lose an id. These tests pin the lock's behaviour and that the adapter uses it.

const here = fileURLToPath(new URL('.', import.meta.url));

/** Process start times come from /proc; where there is none (macOS), the tests that need one are skipped (CodeRabbit #29). */
const noProc = startOf(process.pid) === null && 'needs /proc (process start times)';

/** Run `fn(pid)` with the pid of a live child process (a holder that is alive but not this process). */
async function withLiveChild(fn) {
	const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
	await new Promise((r) => child.once('spawn', r));
	try {
		return await fn(child.pid);
	} finally {
		child.kill();
	}
}

async function tempDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-state-lock-'));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test('a live lock makes a writer wait and then give up with ELOCKED; the step never runs', () =>
	tempDir((dir) => withLiveChild(async (pid) => {
		writeFileSync(join(dir, 'x.lock'), JSON.stringify({ pid, host: hostname(), at: Date.now() }));
		let ran = false;
		const started = Date.now();
		assert.throws(
			() => withLockSync(dir, 'x', () => (ran = true), { waitMs: 60, staleMs: 10_000 }),
			(err) => err.code === 'ELOCKED',
		);
		assert.equal(ran, false);
		assert.ok(Date.now() - started >= 55, 'it waited before giving up');
		assert.ok(existsSync(join(dir, 'x.lock')), 'a live lock is not removed');
	})));

test('a lock past staleMs whose holder on this host is alive is not taken over (CodeRabbit #29): ELOCKED, lock kept', () =>
	tempDir((dir) => withLiveChild(async (pid) => {
		writeFileSync(join(dir, 'slow.lock'), JSON.stringify({ pid, host: hostname(), at: Date.now() - 1_000 }));
		let ran = false;
		assert.throws(() => withLockSync(dir, 'slow', () => (ran = true), { waitMs: 60, staleMs: 10, liveStaleMs: 30_000 }), (err) => err.code === 'ELOCKED');
		assert.equal(ran, false);
		assert.ok(existsSync(join(dir, 'slow.lock')));
	})));

test('a live pid older than liveStaleMs is taken to be reused and taken over; so is a lock naming this process', () =>
	tempDir((dir) => withLiveChild(async (pid) => {
		writeFileSync(join(dir, 'reused.lock'), JSON.stringify({ pid, host: hostname(), at: Date.now() - 60_000 }));
		assert.equal(withLockSync(dir, 'reused', () => 'ran', { waitMs: 50, liveStaleMs: 30_000 }), 'ran');
		// The lock lives only inside one synchronous call, so one naming this process is a leftover from a pid reuse.
		writeFileSync(join(dir, 'self.lock'), JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }));
		assert.equal(withLockSync(dir, 'self', () => 'ran', { waitMs: 50 }), 'ran');
	})));

test('a live holder whose start time matches is kept past liveStaleMs; a recorded start that differs is a reused pid (CodeRabbit #29)', { skip: noProc }, () =>
	tempDir((dir) => withLiveChild(async (pid) => {
		const start = startOf(pid);
		assert.ok(start, 'the live child has a start time');
		assert.ok(Number(start) > Number(startOf(process.pid)), 'a later process has a later start time');
		writeFileSync(join(dir, 'held.lock'), JSON.stringify({ pid, host: hostname(), at: Date.now() - 60_000, start }));
		let ran = false;
		assert.throws(() => withLockSync(dir, 'held', () => (ran = true), { waitMs: 60, staleMs: 10, liveStaleMs: 30 }), (err) => err.code === 'ELOCKED');
		assert.equal(ran, false);
		assert.ok(existsSync(join(dir, 'held.lock')), 'the verified holder keeps its lock');
		writeFileSync(join(dir, 'reused2.lock'), JSON.stringify({ pid, host: hostname(), at: Date.now(), start: `${start}1` }));
		assert.equal(withLockSync(dir, 'reused2', () => 'ran', { waitMs: 50 }), 'ran');
	})));

test('startFromStat: field 22 after the last ")", a comm with ") " inside, and a zombie that never matches', () => {
	const rest = (state) => `${state} 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 21 22`;
	assert.equal(startFromStat(`42 (node) ${rest('S')}`), '987654');
	assert.equal(startFromStat(`42 (a) b (c) ${rest('R')}`), '987654');
	assert.equal(startFromStat(`42 (node) ${rest('Z')}`), 'exited');
	assert.equal(startFromStat(`42 (node) ${rest('X')}`), 'exited');
});

test('the lock records this process\'s start time, and no start where none can be read', () =>
	tempDir(async (dir) => {
		const seen = withLockSync(dir, 'z', () => JSON.parse(readFileSync(join(dir, 'z.lock'), 'utf-8')));
		if (noProc) {
			assert.equal('start' in seen, false, 'without /proc the lock carries no start');
			return;
		}
		assert.equal(seen.start, startOf(process.pid));
		assert.match(seen.start, /^\d+$/);
	}));

test('a stale lock (old on another host, or its process gone) is taken over; the lock is removed after the step, also when it throws', () =>
	tempDir(async (dir) => {
		writeFileSync(join(dir, 'old.lock'), JSON.stringify({ pid: process.pid, host: `${hostname()}-other`, at: Date.now() - 60_000 }));
		assert.equal(withLockSync(dir, 'old', () => 'ran', { waitMs: 50 }), 'ran');
		assert.equal(existsSync(join(dir, 'old.lock')), false);

		writeFileSync(join(dir, 'dead.lock'), JSON.stringify({ pid: 2 ** 30, host: hostname(), at: Date.now() }));
		assert.equal(withLockSync(dir, 'dead', () => 'ran', { waitMs: 50 }), 'ran');

		writeFileSync(join(dir, 'empty.lock'), '');
		const past = new Date(Date.now() - 60_000);
		utimesSync(join(dir, 'empty.lock'), past, past);
		assert.equal(withLockSync(dir, 'empty', () => 'ran', { waitMs: 50 }), 'ran');

		assert.throws(() => withLockSync(dir, 'boom', () => { throw new Error('inner'); }), /inner/);
		assert.equal(existsSync(join(dir, 'boom.lock')), false, 'released after a throw');
	}));

test('the step runs while the lock file exists and holds this process', () =>
	tempDir(async (dir) => {
		const seen = withLockSync(dir, 'y', () => JSON.parse(readFileSync(join(dir, 'y.lock'), 'utf-8')));
		assert.equal(seen.pid, process.pid);
		assert.equal(seen.host, hostname());
	}));

test('the adapter takes the per-member lock under team/.logs/locks for inbox-state changes', () =>
	tempDir((dir) => withLiveChild(async (pid) => {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: [{ name: 'van', type: 'human' }, { name: 'ivy', type: 'ai' }] }));
		const adapter = new FileMessagingAdapter(dir);
		adapter._stateLockOptions = { waitMs: 60, staleMs: 10_000 };
		mkdirSync(join(dir, '.logs', 'locks'), { recursive: true });
		const lock = join(dir, '.logs', 'locks', 'inbox-state-van.lock');
		writeFileSync(lock, JSON.stringify({ pid, host: hostname(), at: Date.now() }));
		await assert.rejects(adapter.setAway('van', true), (err) => err.code === 'ELOCKED');
		assert.equal(readInboxState(inboxStatePath(dir, 'van')).away, null, 'nothing written while another process holds the lock');
		const { rmSync } = await import('node:fs');
		rmSync(lock);
		await adapter.setAway('van', true);
		assert.ok(readInboxState(inboxStatePath(dir, 'van')).away, 'written once the lock is free');
		assert.equal(existsSync(lock), false, 'the adapter released its lock');
		assert.equal(existsSync(join(dir, 'members', 'van', 'inbox-state.json.lock')), false, 'no lock file in the synced folder');
	})));

test('an ask to a member whose state lock is held is delivered, not failed (CodeRabbit #29)', () =>
	tempDir((dir) => withLiveChild(async (pid) => {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: [{ name: 'van', type: 'human' }, { name: 'ivy', type: 'ai' }] }));
		const adapter = new FileMessagingAdapter(dir);
		adapter._stateLockOptions = { waitMs: 60, staleMs: 10_000 };
		await adapter.setAway('van', true);
		mkdirSync(join(dir, '.logs', 'locks'), { recursive: true });
		const lock = join(dir, '.logs', 'locks', 'inbox-state-van.lock');
		writeFileSync(lock, JSON.stringify({ pid, host: hostname(), at: Date.now() }));
		const sent = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'S', body: 'Reply please', expectsReply: true });
		assert.ok((await adapter.listInbox('van')).some((m) => m.id === sent.id), 'delivered to the inbox');
		assert.ok((await adapter.listSent('ivy')).some((m) => m.id === sent.id), 'in the sender\'s sent');
	})));

test('an ask to an away member whose lock fails with another error (not ELOCKED) is delivered, not failed (CodeRabbit #29 round 4)', () =>
	tempDir(async (dir) => {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: [{ name: 'van', type: 'human' }, { name: 'ivy', type: 'ai' }] }));
		const adapter = new FileMessagingAdapter(dir);
		await adapter.setAway('van', true);
		// A file where the lock folder should be: creating the lock fails with EEXIST/ENOTDIR, also as root.
		rmSync(join(dir, '.logs', 'locks'), { recursive: true, force: true });
		writeFileSync(join(dir, '.logs', 'locks'), 'not a folder');
		const errors = [];
		const origError = console.error;
		console.error = (...a) => errors.push(a.join(' '));
		let plain, card;
		try {
			plain = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'S', body: 'Reply please', expectsReply: true });
			card = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Q', body: '1. Which?', questions: [{ text: 'Which?', options: [{ label: 'A' }, { label: 'B' }], recommend: 1 }] });
		} finally {
			console.error = origError;
		}
		assert.notEqual(plain.id, card.id);
		const inbox = (await adapter.listInbox('van')).map((m) => m.id);
		const sent = (await adapter.listSent('ivy')).map((m) => m.id);
		for (const id of [plain.id, card.id]) {
			assert.equal(inbox.filter((x) => x === id).length, 1, 'delivered to the inbox once');
			assert.equal(sent.filter((x) => x === id).length, 1, 'in the sender\'s sent once');
		}
		assert.equal(errors.length, 2, 'one log line per ask');
		assert.match(errors[0], /away hold for van not recorded/);
	}));

test('a card ask to an away member whose state write fails after the lock is taken is delivered, not failed (CodeRabbit #29 round 5)', () =>
	tempDir(async (dir) => {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: [{ name: 'van', type: 'human' }, { name: 'ivy', type: 'ai' }] }));
		const adapter = new FileMessagingAdapter(dir);
		await adapter.setAway('van', true);
		// The lock is taken and the state read works; the write fails: a folder where the temp file goes (EISDIR, also as root).
		const statePath = adapter._statePath('van');
		const stateBefore = readFileSync(statePath, 'utf-8');
		const tmp = `${statePath}.${process.pid}.tmp`;
		mkdirSync(tmp);
		const errors = [];
		const origError = console.error;
		console.error = (...a) => errors.push(a.join(' '));
		let card;
		try {
			card = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Q', body: '1. Which?', questions: [{ text: 'Which?', options: [{ label: 'A' }, { label: 'B' }], recommend: 1 }] });
		} finally {
			console.error = origError;
			rmSync(tmp, { recursive: true, force: true });
		}
		assert.equal((await adapter.listInbox('van')).filter((m) => m.id === card.id).length, 1, 'delivered to the inbox once');
		assert.equal((await adapter.listSent('ivy')).filter((m) => m.id === card.id).length, 1, 'in the sender\'s sent once');
		assert.equal(errors.length, 1, 'one log line');
		assert.match(errors[0], /away hold for van not recorded \(EISDIR\)/);
		assert.equal(readFileSync(statePath, 'utf-8'), stateBefore, 'state file unchanged: not held');
		// The lock was released (a lock left by this process would be taken over silently, so check the file).
		assert.equal(existsSync(join(dir, '.logs', 'locks', 'inbox-state-van.lock')), false, 'lock released');
	}));

function child(teamDir, tag, count) {
	const script = `
		import { FileMessagingAdapter } from ${JSON.stringify(join(here, 'file.mjs'))};
		const a = new FileMessagingAdapter(${JSON.stringify(teamDir)});
		for (let i = 0; i < ${count}; i++) a._updateState('van', (s) => { s.pinned['${tag}-' + i] = 'x'; return true; });
	`;
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
		let err = '';
		p.stderr.on('data', (d) => (err += d));
		p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child ${tag} exited ${code}: ${err}`))));
	});
}

test('three processes changing one member state at once lose no change', () =>
	tempDir(async (dir) => {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: [{ name: 'van', type: 'human' }] }));
		await Promise.all([child(dir, 'a', 150), child(dir, 'b', 150), child(dir, 'c', 150)]);
		assert.equal(Object.keys(readInboxState(inboxStatePath(dir, 'van')).pinned).length, 450);
	}));
