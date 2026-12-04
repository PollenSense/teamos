import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * A synchronous lock for short read-change-write steps that several processes make on one file (PollenSense, review
 * finding 6 of the inbox rework): an exclusive-create file `<dir>/<name>.lock` holding `{ pid, host, at }`.
 *
 * Why synchronous: the callers (inbox-state.json updates) run their read, change and rename as one synchronous step
 * so nothing in the same process interleaves; the lock keeps that shape and closes the window against the other
 * processes (each member's MCP server and the dashboard). Waiting blocks the thread (`Atomics.wait`), which is fine
 * for a step that takes about a millisecond.
 *
 * `dir` must be local to the machine (`team/.logs/locks/`), never in the synced folder. A lock is stale, and taken
 * over, when its process is gone (same host) or, for a holder on another host, when it is older than `staleMs`; a live
 * holder on this host is never taken over. One with no readable content is judged by the file's age. `waitMs` is longer than `staleMs`, so a lock left by a crashed holder is always taken
 * over before a waiter gives up. Giving up throws an error with `code: 'ELOCKED'`.
 * Known small window, as in board/lock.mjs: two waiters that judge the same lock stale in the same instant can both
 * take over. It needs a holder that died (or, on another host, stalled for `staleMs`) first.
 */

const pause = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(pause, 0, 0, ms);

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === 'EPERM';
	}
}

/** The lock's text, or null when it is gone. */
function readText(path) {
	try {
		return readFileSync(path, 'utf-8');
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
}

function isStale(path, text, staleMs) {
	let info = null;
	try {
		info = JSON.parse(text);
	} catch {
		// no usable content
	}
	if (info && typeof info.at === 'number') {
		// A holder on this host that is still alive keeps its lock however long it takes (a waiter gives up with
		// ELOCKED instead); age alone decides only for a holder we cannot check (another host, no pid).
		if (info.host === hostname() && Number.isInteger(info.pid)) return !alive(info.pid);
		return Date.now() - info.at > staleMs;
	}
	try {
		return Date.now() - statSync(path).mtimeMs > staleMs;
	} catch (err) {
		if (err.code === 'ENOENT') return false; // gone: the next attempt takes it
		throw err;
	}
}

export function withLockSync(dir, name, fn, { staleMs = 2_000, waitMs = 5_000, pollMs = 5 } = {}) {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${name}.lock`);
	const deadline = Date.now() + waitMs;
	let mine;
	for (;;) {
		let fd;
		try {
			fd = openSync(path, 'wx');
		} catch (err) {
			if (err.code !== 'EEXIST') throw err;
		}
		if (fd !== undefined) {
			mine = JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() });
			try {
				writeSync(fd, mine);
			} catch (err) {
				closeSync(fd);
				try {
					unlinkSync(path); // never leave an empty lock behind
				} catch {
					// already gone
				}
				throw err;
			}
			closeSync(fd);
			break;
		}
		const text = readText(path);
		let retryNow = text === null; // released between our attempt and our look
		if (text !== null && isStale(path, text, staleMs) && readText(path) === text) {
			try {
				unlinkSync(path);
			} catch (err) {
				if (err.code !== 'ENOENT') throw err;
			}
			retryNow = true;
		}
		// Never past the deadline, also when retrying at once (another process may keep leaving stale locks).
		if (Date.now() >= deadline) {
			throw Object.assign(new Error(`${name} is locked by another process (${path})`), { code: 'ELOCKED' });
		}
		if (!retryNow) sleepSync(pollMs);
	}
	try {
		return fn();
	} finally {
		// Release only our own lock: after a takeover (we ran past staleMs) the file is someone else's.
		try {
			if (readText(path) === mine) unlinkSync(path);
		} catch {
			// a failed release goes stale on its own; it must not replace what fn returned or threw
		}
	}
}
