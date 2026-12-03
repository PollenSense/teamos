import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Per-member inbox state that the mailbox lists cannot hold: `team/members/<name>/inbox-state.json`.
 *
 *   { "pinned": { "<message id>": "<when pinned, ISO>" }, "skipped": { "<ask key>": "<when skipped, ISO>" } }
 *
 * `pinned` is the member's own "Needs me": the message stays in Needs you until they unpin or archive it.
 * `skipped` (PollenSense) holds the asks the member said are not theirs ("Skip"), keyed by attention.mjs `askKey`:
 * the row leaves their attention list; the message itself stays where it is.
 * `away`, `held`, `released` (PollenSense, the away switch): `away: { since }` while the person is away; `held` lists
 * the asks to them the server kept out of their inbox meanwhile; `released` when each was delivered on their return
 * (its age for the overdue flag starts then).
 * More keys can be added next to it; unknown keys are kept as they are when the file is rewritten. A file that
 * cannot be read is moved to `inbox-state.json.bad` when the next change replaces it.
 *
 * Written through a temp file and a rename like the mailboxes (a reader never sees half a file), and read
 * defensively: the file syncs through Drive and can be hand-edited, so anything unexpected reads as "no pins"
 * instead of throwing into the dashboard or an agent's `list_inbox`.
 */

export function inboxStatePath(teamDir, member) {
	return join(teamDir, 'members', member, 'inbox-state.json');
}

/** The file's top-level object; `damaged` when the file exists but is not one (truncated, a sync conflict, hand-edited). */
function readRaw(path) {
	let text;
	try {
		text = readFileSync(path, 'utf-8');
	} catch {
		return { raw: {}, damaged: false }; // no file yet
	}
	try {
		const data = JSON.parse(text);
		if (data && typeof data === 'object' && !Array.isArray(data)) return { raw: data, damaged: false };
	} catch {
		// falls through
	}
	return { raw: {}, damaged: true };
}

/** `{ key -> ISO }` from one top-level key, keeping only string values. */
function stringMap(value) {
	const out = {};
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		for (const [k, at] of Object.entries(value)) if (typeof at === 'string') out[k] = at;
	}
	return out;
}

/** `{ since }` when the away switch is on (a well-formed `away` object with a string `since`), else null. */
function readAway(value) {
	return value && typeof value === 'object' && !Array.isArray(value) && typeof value.since === 'string' ? { since: value.since } : null;
}

/**
 * `{ pinned, skipped, away, held, released }`, with only well-formed entries. `pinned` id -> ISO; `skipped` askKey -> ISO;
 * `away` `{ since }` or null; `held` id -> when held (asks kept back while away); `released` id -> when delivered on return.
 */
export function readInboxState(path) {
	const { raw } = readRaw(path);
	return {
		pinned: stringMap(raw.pinned),
		skipped: stringMap(raw.skipped),
		away: readAway(raw.away),
		held: stringMap(raw.held),
		released: stringMap(raw.released),
	};
}

/** The optional keys as they are written: a key is left out while it is empty and was never in the file. */
function optionalKeys(raw, state) {
	const out = {};
	for (const key of ['skipped', 'held', 'released']) {
		if (Object.keys(state[key]).length || key in raw) out[key] = state[key];
	}
	if (state.away || 'away' in raw) out.away = state.away;
	return out;
}

/**
 * Read, change and write the state as one synchronous step (nothing in this process can interleave). Other processes
 * can: the messaging adapter wraps every call in its per-member lock (`_updateState`, sync-lock.mjs); use that.
 * `change(state)` mutates `state.pinned`, `state.skipped`, `state.away`, `state.held` or `state.released` and returns true when it changed anything.
 */
export function updateInboxState(path, change) {
	const { raw, damaged } = readRaw(path);
	const state = readInboxState(path);
	if (!change(state)) return false;
	mkdirSync(dirname(path), { recursive: true });
	// A file we could not read is not silently overwritten: it is kept next to the new one (one copy) to recover from.
	if (damaged) renameSync(path, `${path}.bad`);
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify({ ...raw, pinned: state.pinned, ...optionalKeys(raw, state) }, null, '\t')}\n`, 'utf-8');
	renameSync(tmp, path);
	return true;
}
