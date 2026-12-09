import type { AttachmentLimits } from './attachments.js';
import type { Question, QuestionState, WaitingItem } from './questions.js';
import type { LinkMap } from './linkify.js';

export interface MemberSummary {
	name: string;
	title: string;
	roles: string[];
	type: 'ai' | 'human';
	active: boolean;
	notes?: string;
	email?: string;
	inboxCount: number;
	/** Inbox messages that need this member (an open question, a wanted reply or a pin), and open questions on archived mail. */
	needsCount?: number;
	todoCount: number;
	blockedCount: number;
	eventCount: number;
	/** Open questions that wait on this member (derived from the messages). */
	waitingCount?: number;
}

/** Effort for the cycle that handles an item, lowest first. README § Model and effort. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface MessageSummary {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	projectCode?: string;
	effort?: Effort;
	hasParent: boolean;
	supersedes?: string[];
	supersededBy?: string;
	fyi?: boolean;
	expectsReply?: boolean;
	/** Members the body tags with @name. */
	mentions?: string[];
}

export interface Message {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	replyTo?: string;
	supersedes?: string[];
	supersededBy?: string;
	projectCode?: string;
	/** The sender's marks: nothing needed (`fyi`), or a written answer wanted (`expectsReply`). */
	fyi?: boolean;
	expectsReply?: boolean;
	/** Members the body tags with @name; the viewer highlights them and each was added to Cc if needed. */
	mentions?: string[];
	/** Names of the images stored with the message (`team/messages/attachments/<id>/`); the body shows them. */
	attachments?: string[];
	/** Questions the message asks (see lib/questions.ts) and, on the way out, where each one stands. */
	questions?: Question[];
	questionState?: QuestionState[];
	effort?: Effort;
	body: string;
	/** Paths in `body` the server could resolve to a link (exact text -> target); see lib/linkify.ts. */
	links?: LinkMap;
	parent?: Message;
}

export type MailBox = 'inbox' | 'sent' | 'archives';

/** One message inside a thread group. No body — bodies load when the thread opens. */
export interface ThreadMessage {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	replyTo?: string;
	projectCode?: string;
	supersedes?: string[];
	supersededBy?: string;
	/** Which of the viewed member's mailboxes hold this id. Empty = ancestor shown for context. */
	boxes: MailBox[];
	/** Reply distance from the root of its own chain, for indentation. */
	depth: number;
	/** Set when the message asks questions: how many are still open. */
	questions?: { open: number; total: number };
	fyi?: boolean;
	expectsReply?: boolean;
	mentions?: string[];
	/** Why it needs the viewed member: `card`, `reply`, `mention`, `pin`. Absent when it does not (FYI, or not theirs). */
	needs?: NeedsReason[];
}

export type NeedsReason = 'card' | 'reply' | 'mention' | 'pin';

/** Messages sharing a subject, with their reply chains resolved through the master store. */
export interface Thread {
	id: string;
	subject: string;
	participants: string[];
	projectCodes: string[];
	messageCount: number;
	inboxCount: number;
	sentCount: number;
	archiveCount: number;
	/** How many of its messages need the viewed member. */
	needsCount: number;
	firstAt: string;
	lastAt: string;
	lastFrom: string;
	preview: string;
	/** Set when a live message in the thread asks questions: how many are open and who they wait on. */
	questions?: { open: number; total: number; waitingOn: string[] };
	messages: ThreadMessage[];
}

/** Thread counts per section, plus the number of messages that need the member, for the tab badge. */
export interface MailboxCounts {
	needs: number;
	fyi: number;
	done: number;
	sent: number;
	needsMessages: number;
}

/** One thing said in a chat session, by the human or by the member. */
export interface ChatTranscriptEntry {
	role: 'human' | 'member';
	text: string;
	at: string;
}

export interface ChatSession {
	id: string;
	member: string;
	human: string;
	startedAt: string;
	lastActiveAt: string;
	/** True while a turn's agent is still running. */
	busy: boolean;
	/**
	 * Set when the viewer is not the human who opened the chat (and not an admin): the
	 * transcript is left out and the pane only says that a chat is open.
	 */
	private?: boolean;
	transcript: ChatTranscriptEntry[];
	/**
	 * Where this chat continued an earlier one: a divider before `transcript[index]`.
	 * `wrappedUp` means everything above it is already recorded in the member's state.
	 */
	breaks: { index: number; at: string; wrappedUp: boolean }[];
	/** The chat this one continues, and the archived record it threads onto. */
	continues: { id: string; messageId: string | null; at: string } | null;
	/** Cycles of this member that finished while the chat was open. */
	cycleCompletions: { at: string; exitCode: number }[];
}

/**
 * What happened to a chat that is no longer open. `unknown` means the dashboard has no
 * record of it (older than a day, or lost); the browser's copy of the conversation is then
 * all there is, and continuing seeds the new chat from it.
 */
export interface ChatGone {
	id: string;
	reason: 'idle' | 'ended' | 'discarded' | 'unknown';
	member?: string;
	human?: string;
	endedAt?: string;
	/** Set when the idle sweep ended it: which clock ran out, and minutes since the last turn. */
	idle?: { kind: 'unwatched' | 'quiet'; minutes: number } | null;
	/**
	 * The wrap-up turn: still `running`, `done`, `failed`, `interrupted` (the dashboard restarted
	 * under it), or `none` (nothing new to record).
	 */
	wrapUp?: 'running' | 'done' | 'failed' | 'interrupted' | 'none';
	/** The archived transcript this ending filed, if it filed one. */
	messageId?: string | null;
	turns?: number;
}

/**
 * Whether a scheduled cycle is in flight for the member, and any open chat.
 * `midCycle` is informational only — a chat runs beside a cycle, not after it.
 */
export interface ChatStatus {
	midCycle: boolean;
	since?: string;
	session: ChatSession | null;
	/** Set when the chat the polling tab has open is no longer open. */
	gone: ChatGone | null;
	/** Member files written since the chat opened (mtime), if a chat is open. */
	changedFiles: string[];
}

/** One stream event from a chat turn. `text` is the member speaking. */
export interface ChatEvent {
	/** `cycle` is out-of-band: a scheduled cycle of this member just finished. */
	kind: 'text' | 'tool' | 'thinking' | 'result' | 'done' | 'error' | 'cycle';
	content?: string;
	detail?: string;
	message?: string;
	exitCode?: number;
	answer?: string;
	event?: string;
	at?: string;
	/** On an `error`: the chat ended before the turn could run. */
	gone?: ChatGone;
}

export interface MessagingInfo {
	adapter: string;
	/** Present when the dashboard can attach images; the limits the browser works to. */
	attachments?: AttachmentLimits;
}

export type TaskStage = 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';

export interface TodoItem {
	/** Set by the tasks adapter; every item read back has one. */
	id?: string;
	title: string;
	priority: string;
	/** `blocked` or absent. */
	status?: string;
	notes?: string;
	description?: string;
	projectCode?: string;
	effort?: Effort;
	/** Board column; absent = todo. */
	stage?: TaskStage;
	parent?: string;
	links?: { type: 'blockedBy' | 'blocks' | 'related' | 'duplicate'; id: string }[];
	/** When it moved to done or canceled. */
	closedAt?: string;
}

/** `GET /api/tasks`: each owner (members, then the shared `_unassigned` list) with open and recently finished tasks. */
export interface TasksView {
	days: number;
	owners: { name: string; type: 'human' | 'ai' | 'none'; open: TodoItem[]; done: TodoItem[] }[];
}

export interface ScheduleEvent {
	id: string;
	title: string;
	description?: string;
	time: string;
	recurrence?: { frequency: 'daily' | 'weekly' | 'monthly'; interval: number; endDate?: string };
	projectCode?: string;
	effort?: Effort;
	isDue?: boolean;
	systemKey?: string;
}

export interface MemberDetail {
	name: string;
	profile: { meta: Record<string, unknown>; body: string };
	state: string;
	todos: { items: TodoItem[] };
	schedule: { events: ScheduleEvent[] };
}

export interface Memo {
	title: string;
	content: string;
	postedAt: string;
	revisedAt?: string;
	expiresAt?: string;
	importance: string;
	authorName: string;
	projectCodes?: string[];
}

export interface Project {
	code: string;
	name: string;
	description: string;
	status: string;
}

export type TicketCounts = Record<string, number>;

export interface SiblingInfo {
	name: string;
	url: string;
}

/** What waits on a member and what they are waiting for (`GET /api/members/:name/waiting`). */
export interface WaitingLists {
	waitingOnMe: WaitingItem[];
	asked: unknown[];
}
