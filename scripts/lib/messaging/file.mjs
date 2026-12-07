import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isEffort, optionalEffort } from '../effort.mjs';
import { pathExists } from '../util.mjs';
import { applyAttachmentsToBody, isAttachmentName, prepareAttachments, removeAttachments, writeAttachments } from './attachments.mjs';
import { askKey, attentionRows } from './attention.mjs';
import { inboxStatePath, readInboxState, updateInboxState } from './inbox-state.mjs';
import { classifyInbox, countNeeds, readMarks, repliedIds, textMatches, validateMarks } from './inbox-rules.mjs';
import { findMentions, missingFromCc, readMentions, refuseTagOnFyi } from './mentions.mjs';
import { QuestionIndex } from './question-index.mjs';
import { checkEntry, countQuestions, ensureQuestionsInBody, parseAnswers, readAnswers, readQuestions, validateQuestions, waitingCounts, waitingOn } from './questions.mjs';
import { withLockSync } from './sync-lock.mjs';

/**
 * File-based messaging adapter.
 *
 * Implements the email-like protocol described in teamos/docs/messages.md:
 *   - Master store at team/messages/<id>.md (one file per message)
 *   - Per-member mailboxes as JSON id lists:
 *       team/members/<name>/inbox.json
 *       team/members/<name>/sent.json
 *       team/members/<name>/archives.json
 */

function makeMessageId() {
	const iso = new Date().toISOString().replace(/:/g, '-'); // 2026-04-13T10-30-45.123Z
	const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
	return `${iso}-${rand}`;
}

/** Frontmatter fields whose value is one line of JSON (lists of objects); every other field keeps the old parsing. */
const JSON_FIELDS = new Set(['questions', 'answers']);

function parseFrontmatterValue(raw, key) {
	const trimmed = raw.trim();
	if (JSON_FIELDS.has(key) && trimmed.startsWith('[') && trimmed.endsWith(']')) {
		try {
			return JSON.parse(trimmed);
		} catch {
			return trimmed;
		}
	}
	if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
		const inner = trimmed.slice(1, -1).trim();
		if (!inner) return [];
		return inner
			.split(',')
			.map((s) => s.trim().replace(/^["']|["']$/g, ''))
			.filter(Boolean);
	}
	return trimmed;
}

function parseFrontmatter(content) {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return { metadata: {}, body: content.trim() };

	const metadata = {};
	for (const line of match[1].split('\n')) {
		const colonIdx = line.indexOf(':');
		if (colonIdx <= 0) continue;
		const key = line.slice(0, colonIdx).trim();
		const value = line.slice(colonIdx + 1);
		metadata[key] = parseFrontmatterValue(value, key);
	}
	return { metadata, body: match[2].trim() };
}

/**
 * A frontmatter value on one line. A line break in a subject, a project code or a name would start a new
 * frontmatter line (`mentions: [..]`, `fyi: true`), so a caller could write fields the server alone is meant to set.
 */
function oneLine(value) {
	return String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/**
 * PollenSense: the key `skipAsk` passes to `sendMessage` for the ask a Skip FYI answers. A Symbol, so no caller of
 * the tools (JSON) can set it. The message stores it as `skipOf: <ask id>`; a skip is not a reply (it closes no ask
 * above it, `_repliedAmong`) and not an answer (`_applyResolution`).
 */
const SKIP_OF = Symbol('skipOf');

function serializeMessage(msg) {
	const lines = ['---'];
	lines.push(`id: ${oneLine(msg.id)}`);
	lines.push(`from: ${oneLine(msg.from)}`);
	lines.push(`to: [${(msg.to ?? []).map(oneLine).join(', ')}]`);
	if (msg.cc?.length) lines.push(`cc: [${msg.cc.map(oneLine).join(', ')}]`);
	lines.push(`subject: ${oneLine(msg.subject)}`);
	lines.push(`sentAt: ${oneLine(msg.sentAt)}`);
	if (msg.replyTo) lines.push(`replyTo: ${oneLine(msg.replyTo)}`);
	if (msg.supersedes?.length) lines.push(`supersedes: [${msg.supersedes.map(oneLine).join(', ')}]`);
	if (msg.supersededBy) lines.push(`supersededBy: ${oneLine(msg.supersededBy)}`);
	if (msg.projectCode) lines.push(`projectCode: ${oneLine(msg.projectCode)}`);
	if (msg.effort) lines.push(`effort: ${msg.effort}`);
	if (msg.ask) lines.push(`ask: ${oneLine(msg.ask)}`);
	if (msg.default) lines.push(`default: ${oneLine(msg.default)}`);
	if (msg.defaultBy) lines.push(`defaultBy: ${oneLine(msg.defaultBy)}`);
	if (msg.resolves) lines.push(`resolves: ${oneLine(msg.resolves)}`);
	if (msg.resolvedBy) lines.push(`resolvedBy: ${oneLine(msg.resolvedBy)}`);
	if (msg.resolvedAt) lines.push(`resolvedAt: ${oneLine(msg.resolvedAt)}`);
	if (msg.resolution) lines.push(`resolution: ${oneLine(msg.resolution)}`);
	if (msg.skipOf) lines.push(`skipOf: ${oneLine(msg.skipOf)}`);
	if (msg.fyi) lines.push('fyi: true');
	if (msg.urgent) lines.push('urgent: true');
	if (msg.expectsReply) lines.push('expectsReply: true');
	if (msg.mentions?.length) lines.push(`mentions: [${msg.mentions.map(oneLine).join(', ')}]`);
	if (msg.attachments?.length) lines.push(`attachments: [${msg.attachments.join(', ')}]`);
	if (msg.questions?.length) lines.push(`questions: ${JSON.stringify(msg.questions)}`);
	if (msg.answers?.length) lines.push(`answers: ${JSON.stringify(msg.answers)}`);
	lines.push('---', '', (msg.body ?? '').trimEnd(), '');
	return lines.join('\n');
}

/** A frontmatter value is one line; a newline in it would start a forged field. */
/** A string field, or undefined. An array (a value that happened to look like `[...]`) is rejoined. */
function optionalString(value) {
	if (Array.isArray(value)) return value.length ? value.join(', ') : undefined;
	return typeof value === 'string' && value ? value : undefined;
}

function normalizeMessage(metadata, body) {
	const supersedes = Array.isArray(metadata.supersedes)
		? metadata.supersedes
		: metadata.supersedes
			? [metadata.supersedes]
			: [];
	return {
		id: typeof metadata.id === 'string' ? metadata.id : '',
		from: typeof metadata.from === 'string' ? metadata.from : 'unknown',
		to: Array.isArray(metadata.to) ? metadata.to : metadata.to ? [metadata.to] : [],
		cc: Array.isArray(metadata.cc) ? metadata.cc : metadata.cc ? [metadata.cc] : [],
		subject: typeof metadata.subject === 'string' ? metadata.subject : '',
		sentAt: typeof metadata.sentAt === 'string' ? metadata.sentAt : '',
		replyTo: typeof metadata.replyTo === 'string' && metadata.replyTo ? metadata.replyTo : undefined,
		supersedes,
		supersededBy:
			typeof metadata.supersededBy === 'string' && metadata.supersededBy ? metadata.supersededBy : undefined,
		projectCode: typeof metadata.projectCode === 'string' && metadata.projectCode ? metadata.projectCode : undefined,
		...(typeof metadata.skipOf === 'string' && metadata.skipOf ? { skipOf: metadata.skipOf } : {}),
		attachments: (Array.isArray(metadata.attachments) ? metadata.attachments : []).filter(isAttachmentName),
		...readMarks(metadata),
		...(isEffort(metadata.effort) ? { effort: metadata.effort } : {}),
		...nonEmpty('mentions', readMentions(metadata)),
		...nonEmpty('questions', readQuestions(metadata.questions)),
		...nonEmpty('answers', readAnswers(metadata.answers)),
		// Untagged (legacy) messages simply have no `ask`.
		ask: ASK_VALUES.includes(metadata.ask) ? metadata.ask : undefined,
		default: optionalString(metadata.default),
		defaultBy: optionalString(metadata.defaultBy),
		resolves: optionalString(metadata.resolves),
		resolvedBy: optionalString(metadata.resolvedBy),
		resolvedAt: optionalString(metadata.resolvedAt),
		resolution: optionalString(metadata.resolution),
		// Frontmatter values are strings: `urgent: true` reads back as 'true'.
		...(metadata.urgent === true || (typeof metadata.urgent === 'string' && metadata.urgent.trim().toLowerCase() === 'true') ? { urgent: true } : {}),
		body,
	};
}

/** `{ [key]: list }` when the list has anything in it; otherwise nothing (so plain messages carry no extra keys). */
function nonEmpty(key, list) {
	return list.length > 0 ? { [key]: list } : {};
}

/** What a send tells its caller about tags: `{ mentioned, addedToCc }`, each only when non-empty. */
function mentionResult({ mentions, addedToCc }) {
	return { ...nonEmpty('mentioned', mentions), ...nonEmpty('addedToCc', addedToCc) };
}

function stripReplyPrefix(subject) {
	return (subject ?? '').replace(/^(re:\s*)+/i, '').trim();
}

function recipientsOf(msg) {
	return [...(msg.to ?? []), ...(msg.cc ?? [])];
}

/**
 * Whether `msg` asks `member` for something (the attention.mjs sources): a question card waiting on them, a reply
 * wanted with them in To, or a tag of them. The away switch holds only these.
 */
function asksOf(msg, member) {
	return (
		(msg.questions ?? []).some((q) => (q.waitingOn ?? msg.to ?? []).includes(member)) ||
		(msg.expectsReply === true && (msg.to ?? []).includes(member)) ||
		(msg.mentions ?? []).includes(member)
	);
}


// ─── Asks: what a message to a human wants from them ──────────────────────────
//
// A human member gets far more mail than they can read, and most of it does
// not need them. So a message an agent *initiates* to a human (no `replyTo`)
// must say what it wants:
//
//   ask: decide — something is needed from them. Upstream adds `default` and
//                 `defaultBy` and lets the default go ahead on silence.
//   ask: fyi    — no attention needed.
//
// PollenSense (POLLENSENSE-CHANGES.md): question cards, `expectsReply` or an
// @tag of a person make a message a decide, and `fyi` makes it an fyi; an
// explicit `ask` must agree. `default`/`defaultBy` are optional, stored and
// ignored; `resolves` is refused (nothing goes ahead on silence); an fyi stays
// in the inbox. A decide without cards closes (resolvedBy is written onto it)
// when a human recipient replies in its thread; one with cards closes when its
// questions are answered.
//
// Replies are conversational and need no `ask`, unless they add a human who
// wasn't on the parent: that counts as starting a thread. Messages from a
// human are not checked. Messages written before this rule read as untagged.

export const ASK_VALUES = ['decide', 'fyi'];

/**
 * PollenSense: an explicit `ask` also sets the matching mark, so the inbox
 * sections (which read marks) treat it the same: decide without cards =
 * expectsReply, fyi = fyi. A decide with cards needs no mark (the cards count).
 */
export function askMarks(marks, ask, questions) {
	if (ask === 'fyi') return { fyi: true };
	if (ask === 'decide' && !questions?.length) return { expectsReply: true };
	return marks;
}

/** Longest `default` accepted. It is a one-line summary; the reasoning goes in the body. */
const MAX_DEFAULT_LENGTH = 300;

/** How far up a reply chain a human's reply looks for the question it answers. */
const MAX_RESOLVE_DEPTH = 32;

/** A bad message: the sender's mistake, so the dashboard answers 400 rather than 500. */
export class MessageValidationError extends Error {
	constructor(message) {
		super(message);
		this.name = 'MessageValidationError';
		this.status = 400;
	}
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * The moment a `defaultBy` passes, in ms. A bare date runs to the end of that
 * day, UTC. NaN when it isn't an ISO date.
 */
export function defaultDeadline(defaultBy) {
	if (typeof defaultBy !== 'string' || !ISO_DATE.test(defaultBy.trim())) return Number.NaN;
	const v = defaultBy.trim();
	return Date.parse(v.length === 10 ? `${v}T23:59:59.999Z` : v);
}

/** True once a decide's `defaultBy` has passed and its default may go ahead. */
export function isOverdue(msg, now = Date.now()) {
	const deadline = defaultDeadline(msg?.defaultBy);
	return Number.isFinite(deadline) && now > deadline;
}

const ASK_HOW_TO = [
	'Pick one:',
	'- a decide: you need something from them. Ask it as question cards (`questions`, one card per decision), or for an open question pass `expectsReply: true` (or `ask: "decide"`). Make the body standalone: what this is, where it lives, what has happened so far, why it matters now. Nothing goes ahead on silence: an unanswered decide waits, so park the item.',
	'- an fyi: nothing is needed from them. Pass `fyi: true` (or `ask: "fyi"`). It lands in the FYI section of their inbox. Send these sparingly; most status belongs in your own docs or with teammates.',
	'Replies (`replyTo` set) need neither, unless they add a human who was not on the parent message: that counts as starting a thread.',
].join('\n');

/**
 * `urgent: true` (PollenSense, away switch) delivers an ask to a person even while they are away. Only for an outage,
 * an exposed credential or a deadline within days. Anything but true, false or absent is refused.
 */
function checkUrgent(op, value) {
	if (value == null || value === false) return false;
	if (value === true) return true;
	throw new MessageValidationError(`${op}: urgent must be true or false, not ${JSON.stringify(value)}.`);
}

export class FileMessagingAdapter {
	constructor(teamDir) {
		this.teamDir = teamDir;
		/** id -> `{ replyTo, sentAt }`. Neither ever changes after a message is written, so it is kept for the process's life. */
		this._replyMeta = new Map();
		this.messagesDir = join(teamDir, 'messages');
		this._questions = new QuestionIndex(
			this.messagesDir,
			(head) => {
				const { metadata } = parseFrontmatter(head);
				return normalizeMessage(metadata, '');
			},
			{ cachePath: join(teamDir, '.logs', 'questions-index.json') },
		);
	}

	// ─── Paths ─────────────────────────────────────────────────────────────────

	_messagePath(id) {
		return join(this.messagesDir, `${id}.md`);
	}

	_mailboxPath(member, kind) {
		return join(this.teamDir, 'members', member, `${kind}.json`);
	}

	// ─── Roster validation ─────────────────────────────────────────────────────
	//
	// Message-party names (from, to, cc) must match members.json exactly. On
	// case-insensitive filesystems (macOS/Windows) a misspelled case writes to
	// the same directory; on case-sensitive filesystems (Linux) it creates a
	// phantom sibling directory — and the two diverge the moment you sync a
	// repo between the two. Validating here catches drift at the source.

	/** members.json entries with a name, or null when there is no readable roster. */
	async _loadRoster() {
		const path = join(this.teamDir, 'members.json');
		try {
			const raw = await readFile(path, 'utf-8');
			const data = JSON.parse(raw);
			if (!Array.isArray(data.members)) return null;
			return data.members.filter((m) => typeof m?.name === 'string' && m.name.length > 0);
		} catch {
			return null;
		}
	}

	/** `[{ name, active }]` from members.json, or null without a roster (then nothing can be tagged). */
	async _loadRosterEntries() {
		try {
			const data = JSON.parse(await readFile(join(this.teamDir, 'members.json'), 'utf-8'));
			if (!Array.isArray(data.members)) return null;
			return data.members
				.filter((m) => typeof m?.name === 'string' && m.name.length > 0)
				.map((m) => ({ name: m.name, active: m.active !== false }));
		} catch {
			return null;
		}
	}

	/**
	 * @mentions (see mentions.mjs): who `body` tags, and the Cc that results. A tagged member who is in neither To
	 * nor Cc is appended to Cc, so the message reaches them; a message marked `fyi` that tags someone is refused.
	 * Runs before the parties are validated so the added Cc is checked like any other. `tags: false` says the body
	 * is a record, not a request (an archived chat transcript): nothing in it tags anyone.
	 */
	async _applyMentions({ from, to, cc, body, fyi, tags }) {
		const roster = tags === false ? null : await this._loadRosterEntries();
		if (!roster) return { cc, mentions: [], addedToCc: [] };
		const mentions = findMentions(body, roster, { sender: from });
		refuseTagOnFyi(fyi, mentions);
		const addedToCc = missingFromCc(mentions, to, cc);
		return { cc: addedToCc.length ? [...(cc ?? []), ...addedToCc] : cc, mentions, addedToCc };
	}

	/** One line per tag in team/.logs/mentions.log (when, sender, tagged, message id, whether Cc was added; never text). */
	async _logMentions({ from, id, sentAt, mentions, addedToCc }) {
		if (mentions.length === 0) return;
		try {
			const dir = join(this.teamDir, '.logs');
			await mkdir(dir, { recursive: true });
			const lines = mentions.map((m) => `${sentAt} from=${from} tagged=${m} id=${id} addedToCc=${addedToCc.includes(m)}\n`);
			await appendFile(join(dir, 'mentions.log'), lines.join(''), 'utf-8');
		} catch {
			// The log is for watching how tags are used; a full disk must not lose a message.
		}
	}

	/** `(name) => boolean` for "is this member a person"; with no roster everyone counts. */
	async _isHuman() {
		try {
			const data = JSON.parse(await readFile(join(this.teamDir, 'members.json'), 'utf-8'));
			const types = new Map((data.members ?? []).map((m) => [m?.name, m?.type]));
			if (![...types.values()].some(Boolean)) return undefined;
			return (name) => types.get(name) === 'human';
		} catch {
			return undefined;
		}
	}

	async _questionSnapshot() {
		return this._questions.snapshot({ isHuman: await this._isHuman() });
	}

	/**
	 * What the thread says about each question of `ask`: the answers from the replies in the store. Used when
	 * an answer is sent (to refuse a bad one with the reason) and when a message is read with its state.
	 */
	async _foldAsk(ask) {
		const { folded } = await this._questionSnapshot();
		return folded.get(ask.id);
	}

	/** Check a reply's `answers` against the ask it replies to; throws with the reason (status 400). */
	async _checkAnswers(answers, { from, replyTo }) {
		const bad = (message) => Object.assign(new Error(message), { status: 400 });
		if (!replyTo) throw bad('answers need replyTo: the message that asked the question');
		const seen = new Set();
		for (const entry of answers) {
			if (entry.ask !== replyTo) throw bad(`answers must reply to the message that asked: ask ${entry.ask} is not replyTo ${replyTo}`);
			if (seen.has(entry.q)) throw bad(`answer ${entry.q} once per message`);
			seen.add(entry.q);
		}
		const ask = await this._readRawMessage(replyTo).catch(() => null);
		if (!ask) throw bad(`answers: message ${replyTo} not found`);
		if (!ask.questions?.length) throw bad(`answers: ${replyTo} asked no questions`);
		if (ask.supersededBy) throw bad(`answers: ${replyTo} was replaced by ${ask.supersededBy}; answer that one`);
		const { folded, ctx } = await this._questionSnapshot();
		const current = folded.get(ask.id);
		if (!current) throw bad(`answers: ${replyTo} asked no questions`);
		for (const entry of answers) {
			const state = current.questions.find((q) => q.id === entry.q);
			if (!state) throw bad(`answers: ${replyTo} has no question ${entry.q}`);
			const verdict = checkEntry(entry, { ask, sender: from, state, ctx });
			if (!verdict.ok) throw bad(`answers: ${verdict.reason}`);
		}
	}

	/**
	 * A message's `effort` sets the effort of the cycle that handles it (effort.mjs). Only a human
	 * may set it: an agent raising another agent's effort would spend on its own judgment what a
	 * person never approved.
	 */
	_checkEffort(op, from, effort, humans) {
		if (effort === undefined || effort === null || effort === '') return undefined;
		if (!humans.has(from)) throw Object.assign(new Error(`${op}: only a human member can set effort on a message`), { status: 400 });
		try {
			return optionalEffort(effort, op);
		} catch (err) {
			throw Object.assign(new Error(err.message), { status: 400 });
		}
	}

	async _loadRosterNames() {
		const roster = await this._loadRoster();
		return roster ? roster.map((m) => m.name) : null;
	}

	/** Names of human members (`type: "human"` in members.json). Empty without a roster. */
	async humanMembers() {
		const roster = await this._loadRoster();
		return new Set((roster ?? []).filter((m) => m.type === 'human').map((m) => m.name));
	}

	_assertInRoster(role, name, roster) {
		if (roster.includes(name)) return;
		const lower = name.toLowerCase();
		const caseMatch = roster.find((n) => n.toLowerCase() === lower);
		if (caseMatch) {
			throw new Error(
				`${role}: "${name}" does not match roster case — members.json declares "${caseMatch}". Use the canonical name to avoid phantom directories on case-sensitive filesystems.`,
			);
		}
		throw new Error(`${role}: "${name}" is not in members.json (known: ${roster.join(', ')}).`);
	}

	async _validateParties(op, from, to, cc) {
		const roster = await this._loadRosterNames();
		if (!roster) return; // No roster file → skip (e.g. test harness)
		this._assertInRoster(`${op}.from`, from, roster);
		for (const r of to) this._assertInRoster(`${op}.to`, r, roster);
		for (const r of cc ?? []) this._assertInRoster(`${op}.cc`, r, roster);
	}

	// ─── Mailbox helpers ───────────────────────────────────────────────────────

	async _readMailbox(member, kind) {
		const path = this._mailboxPath(member, kind);
		try {
			const raw = await readFile(path, 'utf-8');
			const data = JSON.parse(raw);
			return Array.isArray(data.items) ? data.items : [];
		} catch {
			return [];
		}
	}

	/**
	 * The ids in `member`'s inbox, read strictly (PollenSense; CodeRabbit #29 round 4): a missing file is an empty
	 * inbox, but a file that cannot be read or is not a mailbox throws, so a caller that acts on the list (archive a
	 * thread) does not take a broken file for an empty inbox. `_readMailbox` stays lenient for the views.
	 */
	async inboxIdsStrict(member) {
		let raw;
		try {
			raw = await readFile(this._mailboxPath(member, 'inbox'), 'utf-8');
		} catch (err) {
			if (err?.code === 'ENOENT') return [];
			throw err;
		}
		const data = JSON.parse(raw);
		if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error(`inbox of ${member} is not a mailbox (no items list)`);
		return data.items;
	}

	_readMailboxSync(member, kind) {
		try {
			const data = JSON.parse(readFileSync(this._mailboxPath(member, kind), 'utf-8'));
			return Array.isArray(data.items) ? data.items : [];
		} catch {
			return [];
		}
	}

	/**
	 * Replace a mailbox through a temp file and a rename, so a reader never
	 * sees it half-written. A truncated read parses as an empty mailbox: the
	 * dashboard showed that member's inbox as all handled for one refresh, and
	 * a read-modify-write that caught it wrote the empty list back for good.
	 */
	_writeMailboxSync(member, kind, items) {
		const path = this._mailboxPath(member, kind);
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ items }, null, '\t')}\n`, 'utf-8');
		renameSync(tmp, path);
	}

	/**
	 * Read-modify-write a member's mailboxes as one step.
	 *
	 * A mailbox is a JSON list rewritten whole, and every change to one is a
	 * read-modify-write: a delivery appends, archive and unarchive move an id
	 * between two lists. Done with awaits between the read and the write, two
	 * of them interleave and the second writes back what the first removed —
	 * archive two messages at once from the dashboard and one of them lands
	 * back in the inbox, dropped from archives. Here the reads, the change and
	 * the writes run synchronously, so nothing in this process can interleave,
	 * and the window against another process (a member's MCP server delivering
	 * mail) is the few microseconds between a read and a rename. Closing that
	 * too would mean a lock file, which this codebase deliberately does not
	 * have.
	 *
	 * `change` gets the lists by kind and mutates them in place, returning the
	 * kinds it changed; only those are written.
	 */
	_updateMailboxes(member, kinds, change) {
		mkdirSync(dirname(this._mailboxPath(member, kinds[0])), { recursive: true });
		const boxes = Object.fromEntries(kinds.map((kind) => [kind, this._readMailboxSync(member, kind)]));
		const changed = change(boxes);
		for (const kind of changed) this._writeMailboxSync(member, kind, boxes[kind]);
		return changed.length > 0;
	}

	/** Append one id to a mailbox; a no-op when it is already there. */
	async _appendToMailbox(member, kind, id) {
		this._updateMailboxes(member, [kind], (boxes) => {
			if (boxes[kind].includes(id)) return [];
			boxes[kind].push(id);
			return [kind];
		});
	}

	async _removeFromMailbox(member, kind, id) {
		return this._updateMailboxes(member, [kind], (boxes) => {
			const idx = boxes[kind].indexOf(id);
			if (idx === -1) return [];
			boxes[kind].splice(idx, 1);
			return [kind];
		});
	}

	/** Move an id from one mailbox to another. `missing` runs when it is in neither. */
	_moveBetweenMailboxes(member, from, to, id, missing) {
		this._updateMailboxes(member, [from, to], (boxes) => {
			const idx = boxes[from].indexOf(id);
			if (idx === -1) {
				if (boxes[to].includes(id)) return []; // already moved, no-op
				missing();
				return [];
			}
			boxes[from].splice(idx, 1);
			if (!boxes[to].includes(id)) boxes[to].push(id);
			return [from, to];
		});
	}


	// ─── Ask validation, delivery and resolution ───────────────────────────────

	/**
	 * Check the ask fields of an outgoing message and return the ones to store.
	 * Throws a MessageValidationError that says how to fix the message.
	 */
	async _checkAsk(op, msg, humans) {
		const { from, to, cc, replyTo } = msg;
		const fields = {
			ask: msg.ask || undefined,
			default: msg.default == null ? undefined : oneLine(msg.default).trim() || undefined,
			defaultBy: msg.defaultBy == null ? undefined : String(msg.defaultBy).trim() || undefined,
			resolves: msg.resolves ? oneLine(msg.resolves).trim() || undefined : undefined,
		};
		// A human writes what they like, and their asks mean nothing to anyone.
		if (humans.has(from)) {
			return { ask: undefined, default: undefined, defaultBy: undefined, resolves: fields.resolves };
		}
		const humanRecipients = [...new Set([...(to ?? []), ...(cc ?? [])])].filter((r) => humans.has(r));
		const fail = (text) => {
			throw new MessageValidationError(`${op}: ${text}`);
		};

		if (fields.ask !== undefined && !ASK_VALUES.includes(fields.ask)) {
			fail(`ask must be "decide" or "fyi", not ${JSON.stringify(fields.ask)}.\n${ASK_HOW_TO}`);
		}
		// PollenSense: our marks are the same asks under older names. A question
		// card, `expectsReply: true` or an @tag of a person is a decide; `fyi: true`
		// is an fyi. They satisfy the rule below, and an explicit `ask` must agree.
		validateMarks({ fyi: msg.fyi, expectsReply: msg.expectsReply }); // a bad mark says so before the ask rule does
		const hasCards = Array.isArray(msg.questions) && msg.questions.length > 0;
		const tagsHuman = (msg.mentions ?? []).some((m) => humans.has(m));
		const markAsk = hasCards || msg.expectsReply === true || tagsHuman ? 'decide' : msg.fyi === true ? 'fyi' : undefined;
		if (fields.ask && markAsk && fields.ask !== markAsk) {
			fail(
				fields.ask === 'fyi'
					? 'ask: "fyi" means nothing is needed, but this message asks something (question cards or expectsReply). Drop one of them.'
					: 'ask: "decide" asks for something, but this message is marked fyi. Drop one of them.',
			);
		}
		const effectiveAsk = fields.ask || markAsk;
		if (fields.resolves !== undefined) {
			// PollenSense: defaults are off. Nothing goes ahead on silence, so an
			// agent never closes a question by applying its default.
			fail(`\`resolves\` is off here: nothing goes ahead on silence, so an unanswered question waits. Park the item, or supersede the question with an fyi saying it is moot.`);
		}
		// A `resolves` threads under its question, so it is a reply too.
		const parentId = replyTo || fields.resolves;
		// Adding a human to an existing thread counts as starting one: a reply
		// is exempt only for humans already on its parent (from, to or cc). A
		// parent that can't be read leaves every human recipient new.
		let newHumans = humanRecipients;
		if (parentId) {
			const parent = await this._readRawMessage(parentId).catch(() => null);
			const onParent = new Set(parent ? [parent.from, ...recipientsOf(parent)] : []);
			newHumans = humanRecipients.filter((r) => !onParent.has(r));
		}
		if (newHumans.length > 0 && !effectiveAsk) {
			const who = `${newHumans.join(', ')} ${newHumans.length === 1 ? 'is a human member' : 'are human members'}`;
			fail(
				parentId
					? `${who} not on the message you are replying to. Adding a human to an existing thread counts as starting one, so this message must say what it wants from them (or leave them off).\n${ASK_HOW_TO}`
					: `${who}, and a new message to a human must say what it wants from them.\n${ASK_HOW_TO}`,
			);
		}
		if (fields.ask === 'decide' && humanRecipients.length === 0) {
			fail('ask: "decide" is for a question to a human member, and no recipient is human. Drop `ask` for mail between agents.');
		}
		// PollenSense: `default` and `defaultBy` are optional, stored and ignored
		// (POLLENSENSE-CHANGES.md). They are still checked for shape, so a later
		// switch-on does not meet garbage.
		if (fields.default !== undefined || fields.defaultBy !== undefined) {
			if (effectiveAsk !== 'decide') fail('`default` and `defaultBy` only apply to a decide (ask: "decide", a question card or expectsReply). Drop them.');
			if (fields.default !== undefined && fields.default.length > MAX_DEFAULT_LENGTH) {
				fail(`\`default\` is ${fields.default.length} characters; keep it to one line (${MAX_DEFAULT_LENGTH} at most) and put the reasoning in the body.`);
			}
			if (fields.defaultBy !== undefined && !Number.isFinite(defaultDeadline(fields.defaultBy))) {
				fail(`\`defaultBy\` must be an ISO date such as "2026-11-20" or "2026-11-20T17:00:00Z", not ${JSON.stringify(fields.defaultBy)}.`);
			}
		}

		return fields;
	}

	/**
	 * Deliver to each recipient's inbox. Upstream files an agent's FYI straight
	 * to a human's archives; this fork keeps it in the inbox's FYI section.
	 * PollenSense (away switch, Van inma q4): an ask to a human who is away is
	 * held (written, kept out of their inbox, listed in their inbox-state.json)
	 * unless it is `urgent`; `setAway(member, false)` delivers it. Returns the
	 * names it was held for.
	 */
	async _deliver(msg, humans) {
		// PollenSense (Van, inma q1): FYI stays in the inbox's FYI section; nothing is filed to archives on send.
		const held = [];
		for (const recipient of [...new Set([...msg.to, ...(msg.cc ?? [])])]) {
			if (humans.has(recipient) && !msg.urgent && recipient !== msg.from && asksOf(msg, recipient) && this._holdIfAway(recipient, msg.id)) {
				held.push(recipient);
				continue;
			}
			await this._appendToMailbox(recipient, 'inbox', msg.id);
		}
		await this._appendToMailbox(msg.from, 'sent', msg.id);
		return held;
	}

	/** Drop `id` from `member`'s held list; true when it was there. */
	_unhold(member, id) {
		return this._updateState(member, (state) => {
			if (!(id in state.held)) return false;
			delete state.held[id];
			return true;
		});
	}

	/**
	 * Record `id` as held for `member` when their away switch is on; true when held. One synchronous step.
	 * When the hold cannot be recorded (the member's state lock is busy, ELOCKED, or the lock or state file
	 * fails in any other way, e.g. EACCES) the ask is delivered, not held: the message file is already written, so
	 * a send never fails part-way because of the away switch (CodeRabbit #29, rounds 2 and 4); an away person
	 * seeing one ask early is the safe side. The error is logged once on stderr.
	 */
	_holdIfAway(member, id) {
		let held = false;
		try {
			this._updateState(member, (state) => {
				if (!state.away) return false;
				held = true;
				if (id in state.held) return false;
				state.held[id] = new Date().toISOString();
				return true;
			});
		} catch (err) {
			console.error(`teamos: away hold for ${member} not recorded (${err?.code ?? err?.message ?? err}); ${id} delivered instead`);
			return false;
		}
		return held;
	}

	/** Mark a decide closed and take it out of its human recipients' inboxes. */
	async _resolve(target, byId, resolution, humans) {
		const updated = { ...target, resolvedBy: byId, resolvedAt: new Date().toISOString(), resolution };
		await writeFile(this._messagePath(target.id), serializeMessage(updated), 'utf-8');
		for (const r of recipientsOf(target)) {
			if (humans.has(r)) this._moveBetweenMailboxes(r, 'inbox', 'archives', target.id, () => {});
		}
	}

	/**
	 * After a send: an explicit `resolves` closes its target; a human's reply
	 * closes the nearest open decide up its thread that was put to them. PollenSense: a
	 * message with only `expectsReply: true` is not closed here; it clears per recipient
	 * when that person replies (attention.mjs), so one person's reply never answers for another.
	 */
	async _applyResolution(msg, humans) {
		if (msg.skipOf) return; // PollenSense: a Skip says "not mine"; it answers nothing
		if (msg.resolves) {
			const target = await this._readRawMessage(msg.resolves).catch(() => null);
			if (target && target.ask === 'decide' && !target.resolvedBy) {
				await this._resolve(target, msg.id, humans.has(msg.from) ? 'answered' : 'default-applied', humans);
			}
			return;
		}
		if (!humans.has(msg.from) || !msg.replyTo) return;
		const seen = new Set();
		let cur = msg.replyTo;
		for (let i = 0; cur && i < MAX_RESOLVE_DEPTH && !seen.has(cur); i++) {
			seen.add(cur);
			const node = await this._readRawMessage(cur).catch(() => null);
			if (!node) return;
			// PollenSense: a message with question cards closes through answers, not a plain reply.
			if (node.ask === 'decide' && !node.questions?.length && !node.resolvedBy && !node.supersededBy && recipientsOf(node).includes(msg.from)) {
				await this._resolve(node, msg.id, 'answered', humans);
				return;
			}
			cur = node.replyTo;
		}
	}

	// ─── Core operations ───────────────────────────────────────────────────────

	async hasMessages(member) {
		const summaries = await this.listInbox(member);
		return summaries.length > 0;
	}

	async sendMessage(args) {
		const { from, to, subject, body, projectCode, attachments, questions, answers, fyi, expectsReply, effort: effortArg, tags } = args;
		let { cc, replyTo } = args;
		const urgent = checkUrgent('sendMessage', args.urgent);
		const skipOf = typeof args[SKIP_OF] === 'string' ? args[SKIP_OF] : undefined;
		if (!from) throw new Error('sendMessage: from is required');
		if (!Array.isArray(to) || to.length === 0) throw new Error('sendMessage: to is required');
		if (body == null) throw new Error('sendMessage: body is required');

		const tagged = await this._applyMentions({ from, to, cc, body, fyi: fyi === true || args.ask === 'fyi', tags });
		cc = tagged.cc;
		await this._validateParties('sendMessage', from, to, cc);
		const humans = await this.humanMembers();
		const effort = this._checkEffort('sendMessage', from, effortArg, humans);
		const ask = await this._checkAsk('sendMessage', { ...args, cc, replyTo, mentions: tagged.mentions }, humans);
		// A resolution threads under the question it closes.
		if (ask.resolves && !replyTo) replyTo = ask.resolves;

		let derivedSubject = subject;
		if ((!derivedSubject || !derivedSubject.trim()) && replyTo) {
			const parent = await this._readRawMessage(replyTo).catch(() => null);
			if (parent) {
				derivedSubject = `Re: ${stripReplyPrefix(parent.subject)}`;
			}
		}
		if (!derivedSubject || !derivedSubject.trim()) {
			throw new Error('sendMessage: subject is required on new threads');
		}

		// Images are checked and read before anything is written, so a bad one
		// leaves no half-sent message behind.
		const prepared = await prepareAttachments(attachments);
		const checkedQuestions = validateQuestions(questions, { to, cc: cc ?? [], from });
		const checkedAnswers = parseAnswers(answers);
		if (checkedAnswers) await this._checkAnswers(checkedAnswers, { from, replyTo });
		const marks = askMarks(validateMarks({ fyi, expectsReply }), ask.ask, checkedQuestions);

		const id = makeMessageId();
		const sentAt = new Date().toISOString();

		let finalBody = attachments == null ? body : applyAttachmentsToBody(body, id, prepared);
		let questionsAppended = false;
		if (checkedQuestions) ({ body: finalBody, appended: questionsAppended } = ensureQuestionsInBody(finalBody, checkedQuestions));

		await mkdir(this.messagesDir, { recursive: true });
		const content = serializeMessage({
			id,
			from,
			to,
			cc,
			subject: derivedSubject,
			sentAt,
			replyTo,
			projectCode,
			...marks,
			effort,
			mentions: tagged.mentions,
			attachments: prepared.map((a) => a.name),
			questions: checkedQuestions,
			answers: checkedAnswers,
			...ask,
			...(urgent ? { urgent: true } : {}),
			...(skipOf ? { skipOf } : {}),
			body: finalBody,
		});
		await this._writeNewMessage(id, content, prepared);

		const sent = { id, from, to, cc, replyTo, ...ask, ...(skipOf ? { skipOf } : {}) };
		const held = await this._deliver({ ...sent, ...marks, mentions: tagged.mentions, questions: checkedQuestions, urgent }, humans);
		await this._applyResolution(sent, humans);
		await this._logMentions({ from, id, sentAt, ...tagged });

		return { id, sentAt, ...mentionResult(tagged), ...nonEmpty('held', held), ...(questionsAppended ? { questionsAppended: true } : {}) };
	}

	/**
	 * Send a new message that consolidates / replaces one or more earlier
	 * messages from the same sender. The new message gets `supersedes: [...]`
	 * pointing back at its predecessors; each predecessor is rewritten with
	 * `supersededBy: <newId>` so reverse-traversal is O(1). For every
	 * recipient in the union of the predecessors' to+cc:
	 *   - if the predecessor is still in their inbox, we remove it so they
	 *     only see the consolidated version on next read
	 *   - if they have already archived (or otherwise dropped) the
	 *     predecessor, we leave their archive alone — list_inbox/list_archives
	 *     will mark the lingering copy with supersededBy so the agent knows
	 *
	 * The new message is delivered to its `to`/`cc` recipients using the same
	 * inbox-append rules as `sendMessage`.
	 *
	 * `to` (plus optional `cc`) on the new message must cover every recipient
	 * the predecessors reached — otherwise dropped recipients would be left
	 * with neither the predecessor (if removed from inbox) nor a replacement.
	 */
	async supersedeMessage(args) {
		const { from, supersedes, to, subject, body, projectCode, replyTo, attachments, questions, answers, fyi, expectsReply, effort: effortArg, tags } = args;
		let { cc } = args;
		const urgent = checkUrgent('supersedeMessage', args.urgent);
		if (!from) throw new Error('supersedeMessage: from is required');
		if (!Array.isArray(supersedes) || supersedes.length === 0) {
			throw new Error('supersedeMessage: supersedes must list at least one prior message id');
		}
		if (!Array.isArray(to) || to.length === 0) throw new Error('supersedeMessage: to is required');
		if (body == null) throw new Error('supersedeMessage: body is required');

		const tagged = await this._applyMentions({ from, to, cc, body, fyi: fyi === true || args.ask === 'fyi', tags });
		cc = tagged.cc;
		await this._validateParties('supersedeMessage', from, to, cc);
		const humans = await this.humanMembers();
		const effort = this._checkEffort('supersedeMessage', from, effortArg, humans);
		const ask = await this._checkAsk('supersedeMessage', { ...args, cc, mentions: tagged.mentions }, humans);
		if (ask.resolves) {
			throw new MessageValidationError('supersedeMessage: `resolves` is not allowed here. Send it with send_message as a reply to the question.');
		}

		// Load and validate every predecessor up front — no partial commits.
		const predecessors = [];
		for (const prevId of supersedes) {
			const prev = await this._readRawMessage(prevId).catch(() => null);
			if (!prev) throw new Error(`supersedeMessage: predecessor ${prevId} not found`);
			if (prev.from !== from) {
				throw new Error(
					`supersedeMessage: ${prevId} was sent by ${prev.from}, not ${from} — only the original sender can supersede`,
				);
			}
			if (prev.supersededBy) {
				throw new Error(`supersedeMessage: ${prevId} is already superseded by ${prev.supersededBy}`);
			}
			if (prev.questions?.length) {
				const state = await this._foldAsk(prev);
				if (state?.questions.some((q) => q.status !== 'open')) {
					throw Object.assign(
						new Error(
							`supersedeMessage: ${prevId} has questions that were answered or dismissed; answers do not carry across a supersede. Send a follow-up message instead.`,
						),
						{ status: 400 },
					);
				}
			}
			predecessors.push(prev);
		}

		const newRecipients = new Set([...to, ...(cc ?? [])]);
		const droppedRecipients = [];
		for (const prev of predecessors) {
			for (const r of recipientsOf(prev)) {
				if (!newRecipients.has(r)) droppedRecipients.push({ id: prev.id, recipient: r });
			}
		}
		if (droppedRecipients.length) {
			const sample = droppedRecipients
				.slice(0, 3)
				.map((d) => `${d.recipient} (from ${d.id})`)
				.join(', ');
			throw new Error(
				`supersedeMessage: new recipients must cover every predecessor recipient. Missing: ${sample}${droppedRecipients.length > 3 ? `, and ${droppedRecipients.length - 3} more` : ''}. To address a smaller audience, send a regular message instead of superseding.`,
			);
		}

		// Fall back to the most recent predecessor's subject if none provided —
		// keeps the thread title stable in inboxes.
		let derivedSubject = subject;
		if (!derivedSubject || !derivedSubject.trim()) {
			derivedSubject = predecessors[predecessors.length - 1].subject;
		}
		if (!derivedSubject || !derivedSubject.trim()) {
			throw new Error('supersedeMessage: subject could not be derived');
		}

		const prepared = await prepareAttachments(attachments);
		const checkedQuestions = validateQuestions(questions, { to, cc: cc ?? [], from });
		const checkedAnswers = parseAnswers(answers);
		if (checkedAnswers) await this._checkAnswers(checkedAnswers, { from, replyTo });
		const marks = askMarks(validateMarks({ fyi, expectsReply }), ask.ask, checkedQuestions);

		const id = makeMessageId();
		const sentAt = new Date().toISOString();

		let finalBody = attachments == null ? body : applyAttachmentsToBody(body, id, prepared);
		let questionsAppended = false;
		if (checkedQuestions) ({ body: finalBody, appended: questionsAppended } = ensureQuestionsInBody(finalBody, checkedQuestions));

		await mkdir(this.messagesDir, { recursive: true });
		const content = serializeMessage({
			id,
			from,
			to,
			cc,
			subject: derivedSubject,
			sentAt,
			replyTo,
			supersedes: [...supersedes],
			projectCode,
			...marks,
			effort,
			mentions: tagged.mentions,
			attachments: prepared.map((a) => a.name),
			questions: checkedQuestions,
			answers: checkedAnswers,
			...ask,
			...(urgent ? { urgent: true } : {}),
			body: finalBody,
		});
		await this._writeNewMessage(id, content, prepared);

		// Mark each predecessor with supersededBy + remove from any inbox where
		// it still sits unread (so recipients see only the consolidated message).
		let unreadRemoved = 0;
		const stillReachable = [];
		for (const prev of predecessors) {
			const updated = { ...prev, supersededBy: id };
			await writeFile(this._messagePath(prev.id), serializeMessage(updated), 'utf-8');
			for (const recipient of recipientsOf(prev)) {
				const removed = await this._removeFromMailbox(recipient, 'inbox', prev.id);
				if (removed) {
					unreadRemoved++;
					this._unpin(recipient, prev.id);
				} else if (this._unhold(recipient, prev.id)) {
					unreadRemoved++; // held while they were away: the new message replaces it
				} else stillReachable.push({ id: prev.id, recipient });
			}
		}

		// Deliver the new message normally.
		const held = await this._deliver({ id, from, to, cc, ...ask, ...marks, mentions: tagged.mentions, questions: checkedQuestions, urgent }, humans);
		await this._logMentions({ from, id, sentAt, ...tagged });

		return {
			id,
			sentAt,
			supersededIds: [...supersedes],
			unreadRemoved,
			alreadyDelivered: stillReachable.length,
			...mentionResult(tagged),
			...nonEmpty('held', held),
			...(questionsAppended ? { questionsAppended: true } : {}),
		};
	}

	/**
	 * Write a new message's images and then its file, so the message never
	 * names an image that is not there; if the file cannot be written the
	 * images go too.
	 */
	async _writeNewMessage(id, content, prepared) {
		await writeAttachments(this.messagesDir, id, prepared);
		try {
			await writeFile(this._messagePath(id), content, 'utf-8');
		} catch (err) {
			await removeAttachments(this.messagesDir, id);
			throw err;
		}
	}

	async _readRawMessage(id) {
		const content = await readFile(this._messagePath(id), 'utf-8');
		const { metadata, body } = parseFrontmatter(content);
		return normalizeMessage(metadata, body);
	}

	/**
	 * Read a message from the master store. If `inlineParent` is true (default),
	 * the immediately preceding message (replyTo target) is inlined as `parent`,
	 * one level deep. Deeper history is reached by calling read_message again.
	 */
	async readMessage(id, { inlineParent = true, withPaths = false, withState = false } = {}) {
		const msg = await this._readRawMessage(id);
		if (inlineParent && msg.replyTo) {
			const parent = await this._readRawMessage(msg.replyTo).catch(() => null);
			if (parent) msg.parent = parent;
		}
		if (withPaths) {
			this._addAttachmentPaths(msg);
			if (msg.parent) this._addAttachmentPaths(msg.parent);
		}
		if (withState) {
			await this._addQuestionState(msg);
			if (msg.parent) await this._addQuestionState(msg.parent);
		}
		return msg;
	}

	/** `questionState`: each question as folded from the thread (status, answer, also, earlier, reopens, conflict). */
	async _addQuestionState(msg) {
		if (!msg.questions?.length) return;
		const folded = await this._foldAsk(msg);
		if (folded) msg.questionState = folded.questions;
	}

	/**
	 * What `member` owes and is waiting for: `{ waitingOnMe, asked }` (see questions.mjs `waitingOn` and `askedBy`).
	 * Derived from the whole store on every call; it never touches a mailbox.
	 */
	async listQuestions(member) {
		const lists = await this._questions.lists(member, { isHuman: await this._isHuman() });
		// PollenSense: a card question the member skipped is not theirs (an agent's Skip is no dismissal, so it stays
		// open for the others; it leaves this member's list only).
		// A card held while the member is away is not theirs yet either (it arrives on release).
		const { skipped, held } = readInboxState(this._statePath(member));
		return { ...lists, waitingOnMe: lists.waitingOnMe.filter((w) => !(askKey(w.askId, w.q) in skipped) && !(w.askId in held)) };
	}

	/** How many open questions wait on each member, from one pass over the store: `{ [name]: n }`. */
	async waitingCounts() {
		const states = [...(await this.questionStates()).values()];
		const counts = waitingCounts(states);
		// PollenSense: as in listQuestions, a member's skipped and held asks do not count for them.
		for (const name of Object.keys(counts)) {
			const { skipped, held } = readInboxState(this._statePath(name));
			if (!Object.keys(skipped).length && !Object.keys(held).length) continue;
			const n = waitingOn(name, states).filter((w) => !(askKey(w.askId, w.q) in skipped) && !(w.askId in held)).length;
			if (n > 0) counts[name] = n;
			else delete counts[name];
		}
		return counts;
	}

	/** The folded state of every ask in the store: Map from the asking message's id to `foldAsk`'s result. */
	async questionStates() {
		return (await this._questionSnapshot()).folded;
	}

	/**
	 * For agents: `attachmentPaths` lists each image's absolute path, so the Read tool can open it
	 * (the body only has the path relative to `team/messages/`). Opt-in because the dashboard serves
	 * these messages to browsers and has no use for the server's directory layout.
	 */
	_addAttachmentPaths(msg) {
		if (msg.attachments?.length) {
			msg.attachmentPaths = msg.attachments.map((name) => resolve(this.messagesDir, 'attachments', msg.id, name));
		}
	}

	async _summariesFromIds(ids) {
		const entries = [];
		let asks = null; // the folded asks, computed once and only if some message in the list has questions
		for (const id of ids) {
			const msg = await this._readRawMessage(id).catch(() => null);
			if (!msg) continue;
			let questions;
			if (msg.questions?.length) {
				asks ??= await this.questionStates();
				const folded = asks.get(msg.id);
				if (folded) questions = countQuestions(folded);
			}
			entries.push({
				id: msg.id,
				from: msg.from,
				to: msg.to,
				cc: msg.cc,
				subject: msg.subject,
				sentAt: msg.sentAt,
				projectCode: msg.projectCode,
				...(msg.effort ? { effort: msg.effort } : {}),
				hasParent: !!msg.replyTo,
				supersedes: msg.supersedes?.length ? msg.supersedes : undefined,
				supersededBy: msg.supersededBy,
				...(msg.fyi ? { fyi: true } : {}),
				...(msg.expectsReply ? { expectsReply: true } : {}),
				...(msg.mentions?.length ? { mentions: msg.mentions } : {}),
				questions,
				ask: msg.ask,
				default: msg.default,
				defaultBy: msg.defaultBy,
				resolves: msg.resolves,
				resolvedBy: msg.resolvedBy,
				resolution: msg.resolution,
			});
		}
		entries.sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''));
		return entries;
	}

	/**
	 * Drop entries whose supersededBy target is also present in `visibleIds`.
	 * The lingering predecessor is hidden because the consolidated version is
	 * reachable in the same mailbox; if the consolidation isn't reachable we
	 * keep the predecessor visible so the recipient never silently loses a
	 * message.
	 */
	_collapseSuperseded(entries, visibleIds) {
		const visible = new Set(visibleIds);
		return entries.filter((e) => !(e.supersededBy && visible.has(e.supersededBy)));
	}

	async listInbox(member) {
		const ids = await this._readMailbox(member, 'inbox');
		const archived = await this._readMailbox(member, 'archives');
		const entries = await this._summariesFromIds(ids);
		// A predecessor is hidden if its consolidated version is reachable in
		// either the inbox or the archives — both count as "the recipient has
		// the new message".
		return this._collapseSuperseded(entries, [...ids, ...archived]);
	}

	/**
	 * @param {string} member
	 * @param {{ to?: string[] }} [opts] — when `to` is provided, only sent
	 *   messages whose to+cc intersects the requested member set are returned.
	 *   Used by agents to find recent threads with a given audience before
	 *   composing or superseding.
	 */
	async listSent(member, opts = {}) {
		const ids = await this._readMailbox(member, 'sent');
		const entries = await this._summariesFromIds(ids);
		const filter = opts.to;
		if (Array.isArray(filter) && filter.length > 0) {
			const want = new Set(filter);
			return entries.filter((e) => {
				const recipients = [...(e.to ?? []), ...(e.cc ?? [])];
				return recipients.some((r) => want.has(r));
			});
		}
		return entries;
	}

	async listArchives(member) {
		const ids = await this._readMailbox(member, 'archives');
		const inbox = await this._readMailbox(member, 'inbox');
		const entries = await this._summariesFromIds(ids);
		return this._collapseSuperseded(entries, [...ids, ...inbox]);
	}

	async archiveMessage(member, id) {
		this._moveBetweenMailboxes(member, 'inbox', 'archives', id, () => {
			throw new Error(`archiveMessage: ${id} is not in ${member}'s inbox`);
		});
		// Handled is handled: a pin ("Needs me") does not outlive the message leaving the inbox.
		this._unpin(member, id);
	}

	async unarchiveMessage(member, id) {
		this._moveBetweenMailboxes(member, 'archives', 'inbox', id, () => {
			throw new Error(`unarchiveMessage: ${id} is not in ${member}'s archives`);
		});
	}

	/**
	 * Delete a message from a member's inbox without archiving it.
	 * Used by the UI for explicit "discard" actions.
	 */
	async deleteInboxMessage(member, id) {
		await this._removeFromMailbox(member, 'inbox', id);
		this._unpin(member, id);
	}

	async deleteArchivedMessage(member, id) {
		await this._removeFromMailbox(member, 'archives', id);
	}

	// ─── Inbox sections ("Needs you" / FYI) and pins ───────────────────────────
	//
	// The sections are a view over the inbox (see inbox-rules.mjs); only a pin is stored, in the member's
	// inbox-state.json. Nothing here moves a message between mailboxes.

	_statePath(member) {
		return inboxStatePath(this.teamDir, member);
	}

	/**
	 * Read, change and write `member`'s inbox-state.json (see inbox-state.mjs) under the member's lock in
	 * team/.logs/locks/ (outside the Drive sync): the MCP servers and the dashboard are separate processes, and a
	 * hold racing a release could otherwise lose an id (review finding 6). `_stateLockOptions` is for tests.
	 */
	_updateState(member, change) {
		const dir = join(this.teamDir, '.logs', 'locks');
		return withLockSync(dir, `inbox-state-${member}`, () => updateInboxState(this._statePath(member), change), this._stateLockOptions);
	}

	/** Drop a pin; a no-op when there is none (and no file is written then). */
	_unpin(member, id) {
		this._updateState(member, (state) => {
			if (!(id in state.pinned)) return false;
			delete state.pinned[id];
			return true;
		});
	}

	/** Pin a message in the member's inbox ("Needs me"): it stays in Needs you until unpinned or archived. */
	async pinMessage(member, id) {
		const roster = await this._loadRosterNames();
		if (roster) this._assertInRoster('pinMessage.member', member, roster);
		if (!(await this._readMailbox(member, 'inbox')).includes(id)) {
			throw Object.assign(new Error(`pinMessage: ${id} is not in ${member}'s inbox`), { status: 404 });
		}
		this._updateState(member, (state) => {
			if (id in state.pinned) return false;
			state.pinned[id] = new Date().toISOString();
			return true;
		});
	}

	async unpinMessage(member, id) {
		const roster = await this._loadRosterNames();
		if (roster) this._assertInRoster('unpinMessage.member', member, roster);
		this._unpin(member, id);
	}

	/** `{ replyTo, sentAt }` of a message, read once; null when the message is not in the store. */
	async _replyMetaOf(id) {
		let meta = this._replyMeta.get(id);
		if (!meta) {
			const msg = await this._readRawMessage(id).catch(() => null);
			if (!msg) return null;
			meta = { replyTo: msg.replyTo, sentAt: msg.sentAt || '', skipOf: msg.skipOf };
			this._replyMeta.set(id, meta);
		}
		return meta;
	}

	/**
	 * The ids `member` has replied to, among `candidates` (inbox messages that ask for a reply): every ancestor,
	 * through `replyTo`, of a message they sent after the oldest candidate. Reads messages only when there is a
	 * candidate, so a mailbox without `expectsReply` mail costs nothing, and each message at most once per process.
	 */
	async _repliedAmong(member, candidates) {
		if (candidates.length === 0) return new Set();
		const oldest = candidates.reduce((min, c) => ((c.sentAt || '') < min ? c.sentAt || '' : min), candidates[0].sentAt || '');
		const sent = [];
		for (const id of await this._readMailbox(member, 'sent')) {
			const meta = await this._replyMetaOf(id);
			// A Skip reply is no reply: its own ask leaves through `skipped`, and the asks above it stay open.
			if (meta?.replyTo && !meta.skipOf && meta.sentAt > oldest) sent.push({ id, replyTo: meta.replyTo });
		}
		return repliedIds(sent, async (id) => (await this._replyMetaOf(id))?.replyTo);
	}

	/**
	 * The ids of the member's archived messages that contain `query` (subject, body, people, project code),
	 * newest first, at most `limit`. Reads only that member's archive; superseded predecessors are skipped like
	 * everywhere else.
	 */
	async searchArchives(member, query, { limit = 500 } = {}) {
		if (typeof query !== 'string' || query.trim().length < 2) return [];
		const found = [];
		for (const entry of await this.listArchives(member)) {
			const msg = await this._readRawMessage(entry.id).catch(() => null);
			if (msg && textMatches(msg, query)) found.push({ id: msg.id, sentAt: msg.sentAt });
		}
		found.sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''));
		return found.slice(0, limit).map((m) => m.id);
	}

	/**
	 * The member's inbox cut into sections: `{ inbox, needs, needsCount }`.
	 *   - `inbox`: what `listInbox` returns;
	 *   - `needs`: `{ [id]: reasons }` for every message that needs the member (`card`, `reply`, `pin`; see
	 *     inbox-rules.mjs). A message with an open question for the member counts wherever it is (inbox, archive,
	 *     or deleted from both), because the asker is still waiting; the other two reasons need it in the inbox;
	 *   - `needsCount`: the size of `needs`.
	 * Everything in `inbox` that is not in `needs` is FYI. `opts.folded` is `questionStates()`: pass it when
	 * sectioning many members so the questions are folded once.
	 */
	async inboxSections(member, { folded } = {}) {
		const inbox = await this.listInbox(member);
		const archived = new Set(await this._readMailbox(member, 'archives'));
		const state = readInboxState(this._statePath(member));
		// A card question the member skipped does not keep its message in Needs you (an agent's Skip is no dismissal).
		const waitingAsks = new Set(
			waitingOn(member, [...(folded ?? (await this.questionStates())).values()])
				.filter((w) => !(askKey(w.askId, w.q) in state.skipped))
				.map((w) => w.askId),
		);
		const inInbox = new Set(inbox.map((m) => m.id));
		const pinned = new Set(Object.keys(state.pinned));
		for (const id of Object.keys(state.held)) waitingAsks.delete(id); // held while away: not theirs to see yet
		const asks = inbox.filter((m) => m.from !== member && ((m.expectsReply && m.to?.includes(member)) || m.mentions?.includes(member)));
		const replied = await this._repliedAmong(member, asks);
		// A Skip of a reply-wanted message or a tag (key `<id>#`) takes it out of Needs you like a reply did.
		for (const m of asks) if (askKey(m.id) in state.skipped) replied.add(m.id);
		const classified = classifyInbox(inbox, member, { cards: waitingAsks, replied, pinned });
		for (const id of waitingAsks) {
			if (inInbox.has(id)) continue;
			if (archived.has(id) || (await this._readRawMessage(id).catch(() => null))) classified.set(id, ['card']);
		}
		const needs = {};
		for (const [id, reasons] of classified) if (reasons.length > 0) needs[id] = reasons;
		return { inbox, needs, needsCount: countNeeds(classified) };
	}

	/**
	 * What `member` owes, one row per open ask (attention.mjs `attentionRows`; PollenSense). The sources are the
	 * asks, not the inbox: a card that waits on the member counts wherever its message is, and a reply-wanted or
	 * tagging message counts in the inbox or the archives (archiving does not hide an ask). Rows the member skipped
	 * are left out. `opts.folded` is `questionStates()`, `opts.now` the clock (tests).
	 */
	async attention(member, { folded, now } = {}) {
		const roster = await this._loadRosterNames();
		if (roster) this._assertInRoster('attention.member', member, roster);
		const waiting = waitingOn(member, [...(folded ?? (await this.questionStates())).values()]);
		const ids = [...new Set([...(await this._readMailbox(member, 'inbox')), ...(await this._readMailbox(member, 'archives'))])];
		const messages = [];
		const withCards = new Set();
		for (const id of ids) {
			const msg = await this._readRawMessage(id).catch(() => null);
			if (!msg) continue;
			if (msg.questions?.length) withCards.add(msg.id);
			messages.push(msg);
		}
		const candidates = messages.filter((m) => m.from !== member && !withCards.has(m.id) && ((m.expectsReply && m.to?.includes(member)) || m.mentions?.includes(member)));
		const replied = await this._repliedAmong(member, candidates);
		const state = readInboxState(this._statePath(member));
		const skipped = new Set(Object.keys(state.skipped));
		const held = new Set(Object.keys(state.held));
		return attentionRows(member, {
			waiting: waiting.filter((w) => !held.has(w.askId)),
			// A decide closed by a recipient's reply no longer asks anyone to reply; a tag of this member is its own ask
			// (kept as a mention row, never a reply row, even when the member is also in `to`).
			messages: messages
				.filter((m) => !held.has(m.id) && !(m.resolvedBy && !m.mentions?.includes(member)))
				.map((m) => (m.resolvedBy ? { ...m, expectsReply: false } : m)),
			withCards,
			replied,
			skipped,
			releasedAt: state.released,
			...(now === undefined ? {} : { now }),
		});
	}

	/**
	 * Skip ("not me", PollenSense plan point 4): the ask leaves `member`'s attention list and the asker hears it in one
	 * short FYI reply in the thread. A card question skipped by a person is also recorded as dismissed in that reply, so
	 * it clears for everyone (an agent cannot dismiss; its skip stays its own). `q` is the question id for a card, absent
	 * for a reply-wanted message or a tag. Only an ask on the member's own list can be skipped (404 otherwise); skipping
	 * one twice changes nothing. Returns `{ skipped, messageId? }`.
	 */
	async skipAsk(member, askId, q) {
		const key = askKey(askId, q);
		if (key in readInboxState(this._statePath(member)).skipped) return { skipped: false };
		const row = (await this.attention(member)).find((r) => r.askId === askId && (r.q ?? null) === (q ?? null));
		if (!row) {
			// A skip of the same ask that won the race hides the row: that is a repeat, not an unknown ask.
			if (key in readInboxState(this._statePath(member)).skipped) return { skipped: false };
			throw Object.assign(new Error(`skipAsk: ${key} is not an open ask for ${member}`), { status: 404 });
		}
		const dismiss = row.kind === 'card' && (await this.humanMembers()).has(member);
		// Reserve the skip under the lock before sending, so two skips of one ask send one FYI; undone if the send fails.
		const at = new Date().toISOString();
		const reserved = this._updateState(member, (state) => {
			if (key in state.skipped) return false;
			state.skipped[key] = at;
			return true;
		});
		if (!reserved) return { skipped: false };
		// Every line of the ask's text is quoted: a tag in it is shown, not re-sent (an fyi that tags is refused).
		const quoted = String(row.text ?? '').split('\n').map((line) => `> ${line}`).join('\n');
		let sent;
		try {
			sent = await this.sendMessage({
				from: member,
				to: [row.from],
				replyTo: askId,
				fyi: true,
				[SKIP_OF]: askId,
				body: `${member} passed on this (not theirs to answer):\n\n${quoted}`,
				...(dismiss ? { answers: [{ ask: askId, q, dismissed: true }] } : {}),
			});
		} catch (err) {
			this._updateState(member, (state) => {
				if (state.skipped[key] !== at) return false;
				delete state.skipped[key];
				return true;
			});
			throw err;
		}
		return { skipped: true, messageId: sent.id };
	}

	// ─── Away switch (PollenSense, plan point 6b) ──────────────────────────────

	/** `{ away: { since } | null, held: number }` for a member. */
	async awayState(member) {
		const roster = await this._loadRosterNames();
		if (roster) this._assertInRoster('awayState.member', member, roster);
		const state = readInboxState(this._statePath(member));
		return { away: state.away, held: Object.keys(state.held).length };
	}

	/**
	 * Turn `member`'s away switch on or off. On: new asks to them are held (see `_deliver`). Off: every held message is
	 * delivered to their inbox at once (its age for the overdue flag starts now), and they get ONE FYI listing them
	 * (who, subject, when held), from themselves since TeamOS has no sender of its own. Only human members have the
	 * switch. Turning it on twice keeps the first `since`; turning it off when it is off still releases anything held
	 * (the release command after an undo). Returns `{ away, released: ids, summaryId?, kept? }`; `kept` lists ids that
	 * could not be read and are still held (run the release again).
	 */
	async setAway(member, on) {
		const roster = await this._loadRosterNames();
		if (roster) this._assertInRoster('setAway.member', member, roster);
		if (!(await this.humanMembers()).has(member)) {
			throw Object.assign(new Error(`setAway: ${member} is not a human member; only people have an away switch`), { status: 400 });
		}
		const now = new Date().toISOString();
		if (on) {
			this._updateState(member, (state) => {
				if (state.away) return false;
				state.away = { since: now };
				return true;
			});
			return { away: readInboxState(this._statePath(member)).away, released: [] };
		}
		// One synchronous step: from here on nothing new is held. `held` keeps its ids until each one is in the inbox
		// (review finding 5), so a crash or a failed read part-way leaves the rest held and the release command, run
		// again, delivers them (the inbox append ignores an id already there).
		let taken = [];
		this._updateState(member, (state) => {
			taken = Object.entries(state.held).sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
			if (!state.away) return false;
			state.away = null;
			return true;
		});
		const lines = [];
		const released = [];
		const kept = [];
		for (const [id, heldAt] of taken) {
			let msg;
			try {
				msg = await this._readRawMessage(id);
			} catch (err) {
				if (err?.code === 'ENOENT') this._unhold(member, id); // deleted meanwhile: nothing to deliver
				else kept.push(id); // unreadable now: stays held for the next release
				continue;
			}
			await this._appendToMailbox(member, 'inbox', id);
			// Only the release that takes the id out of `held` reports it: two releases at once (a double click, the
			// dashboard and the release command together) both see the same held list, and each id must reach exactly
			// one summary (second review, finding 1).
			const mine = this._updateState(member, (state) => {
				if (!(id in state.held)) return false;
				delete state.held[id];
				state.released[id] = now;
				return true;
			});
			if (!mine) continue;
			released.push(id);
			lines.push(`> - ${oneLine(msg.from)}: ${oneLine(msg.subject) || '(no subject)'} (held ${heldAt.slice(0, 16).replace('T', ' ')}Z)`);
		}
		const keptOut = kept.length ? { kept } : {};
		if (lines.length === 0) return { away: null, released: [], ...keptOut };
		const summary = await this.sendMessage({
			from: member,
			to: [member],
			subject: `Held while you were away: ${lines.length} ${lines.length === 1 ? 'ask' : 'asks'}`,
			fyi: true,
			body: `These came in while your away switch was on. They are in your inbox now, under Needs you. (Quoted, so a tag in a subject is not sent again.)\n\n${lines.join('\n')}`,
		});
		return { away: null, released, summaryId: summary.id, ...keptOut };
	}
}
