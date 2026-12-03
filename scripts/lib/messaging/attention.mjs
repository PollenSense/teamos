/**
 * Attention: what a member owes, one row per open ask (PollenSense, POLLENSENSE-CHANGES.md; plan
 * pollen-bot docs/teamos-inbox-rework-plan-2026-11-25.md point 3).
 *
 * Pure (no files): the adapter reads the facts and passes them in. A row is
 *   - `card`:    an open question card that waits on the member (one row per question, not per message), or
 *   - `reply`:   a message marked `expectsReply` with the member in To, and no reply from them in the thread since, or
 *   - `mention`: a message that tags the member (`@name`), no reply from them in the thread since.
 * A message that carries question cards adds no `reply` or `mention` row: its cards are its asks, and they close
 * through answers (so an answered card with "reply wanted" on it no longer counts).
 * Archiving never hides a row: the sources are the asks, not the inbox. A row the member skipped ("not me") is left
 * out. A row open longer than OVERDUE_MS is `overdue` and sorts first; then oldest first.
 */

export const OVERDUE_MS = 48 * 3_600_000;
const MAX_TEXT = 200;

/** The key a skip is stored under: `<message id>#<question id>`, or `<message id>#` for a reply or mention. */
export function askKey(askId, q) {
	return `${askId}#${q ?? ''}`;
}

/** First non-empty line of a body, trimmed and cut to MAX_TEXT characters. */
export function firstLine(body) {
	const line = (body ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
	return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
}

/**
 * @param {string} member
 * @param {{
 *   waiting?: { askId: string, q: string, text: string, asker: string, subject?: string, since?: string, options?: unknown[], recommend?: number }[],
 *   messages?: { id: string, from: string, to?: string[], subject?: string, body?: string, sentAt?: string, expectsReply?: boolean, mentions?: string[], supersededBy?: string }[],
 *   withCards?: Set<string>,
 *   replied?: Set<string>,
 *   skipped?: Set<string>,
 *   now?: number,
 * }} facts
 *   `waiting`: questions.mjs `waitingOn(member, ...)`; `messages`: the member's messages (inbox and archives, no
 *   duplicates needed: ids are de-duplicated here); `withCards`: ids of messages that carry question cards (open or
 *   not); `replied`: inbox-rules.mjs `repliedIds` for the member; `skipped`: askKey values the member skipped.
 * @returns rows `{ kind, askId, q, from, subject, text, since, overdue, messageId, options?, recommend? }`
 */
export function attentionRows(member, { waiting = [], messages = [], withCards = new Set(), replied = new Set(), skipped = new Set(), now = Date.now() } = {}) {
	const rows = [];
	const overdue = (since) => {
		const t = Date.parse(since ?? '');
		return Number.isFinite(t) && now - t > OVERDUE_MS;
	};
	for (const w of waiting) {
		if (skipped.has(askKey(w.askId, w.q))) continue;
		rows.push({
			kind: 'card',
			askId: w.askId,
			q: w.q,
			from: w.asker,
			subject: w.subject ?? '',
			text: w.text,
			since: w.since ?? '',
			overdue: overdue(w.since),
			messageId: w.askId,
			options: w.options,
			recommend: w.recommend,
		});
	}
	const seen = new Set();
	for (const m of messages) {
		if (!m || seen.has(m.id)) continue;
		seen.add(m.id);
		if (m.supersededBy || m.from === member || withCards.has(m.id) || replied.has(m.id)) continue;
		const kind = m.expectsReply && m.to?.includes(member) ? 'reply' : m.mentions?.includes(member) ? 'mention' : null;
		if (!kind || skipped.has(askKey(m.id))) continue;
		rows.push({
			kind,
			askId: m.id,
			q: null,
			from: m.from,
			subject: m.subject ?? '',
			text: firstLine(m.body) || m.subject || '',
			since: m.sentAt ?? '',
			overdue: overdue(m.sentAt),
			messageId: m.id,
		});
	}
	return rows.sort(
		(a, b) =>
			Number(b.overdue) - Number(a.overdue) ||
			a.since.localeCompare(b.since) ||
			a.askId.localeCompare(b.askId) ||
			(a.q ?? '').localeCompare(b.q ?? ''),
	);
}
