/**
 * @typedef {Object} MessageSummary
 * @property {string} id
 * @property {string} from
 * @property {string[]} to
 * @property {string[]} [cc]
 * @property {string} subject
 * @property {string} sentAt
 * @property {string} [projectCode]
 * @property {boolean} hasParent
 * @property {{ open: number, total: number }} [questions] — set when the message asks questions
 * @property {string[]} [supersedes] — ids of prior messages this one consolidates / replaces
 * @property {string} [supersededBy] — id of a later message that consolidates / replaces this one
 * @property {'decide'|'fyi'} [ask] — what a message to a human wants; absent on replies and legacy mail
 * @property {string} [default] — decide, optional: what would happen on no answer; stored, never acted on (PollenSense)
 * @property {string} [defaultBy] — decide, optional: ISO date; stored, never acted on (PollenSense)
 * @property {string} [resolves] — legacy mail only: id of the decide it closed (sending one is refused here)
 * @property {string} [resolvedBy] — decide: id of the message that closed it (written by the adapter)
 * @property {'answered'|'default-applied'} [resolution] — decide: how it closed ('default-applied' only on legacy mail)
 */

/**
 * @typedef {Object} AskFields
 * @property {'decide'|'fyi'} [ask]
 * @property {string} [default]
 * @property {string} [defaultBy]
 */

/**
 * @typedef {Object} MessagingAdapter
 * @property {(member: string) => Promise<boolean>} hasMessages
 * @property {(args: { from: string, to: string[], cc?: string[], subject?: string, body: string, replyTo?: string, projectCode?: string, attachments?: { path: string, name?: string, ref?: string }[], questions?: Object[], answers?: Object[] } & AskFields) => Promise<{ id: string, sentAt: string, questionsAppended?: boolean }>} sendMessage
 * @property {(args: { from: string, supersedes: string[], to: string[], cc?: string[], subject?: string, body: string, replyTo?: string, projectCode?: string, attachments?: { path: string, name?: string, ref?: string }[], questions?: Object[] } & AskFields) => Promise<{ id: string, sentAt: string, supersededIds: string[], unreadRemoved: number, alreadyDelivered: number }>} supersedeMessage
 * @property {(id: string, opts?: { inlineParent?: boolean, withPaths?: boolean, withState?: boolean }) => Promise<Object>} readMessage — `withPaths` adds `attachmentPaths` (absolute image paths) for agents, `withState` adds `questionState` for a message that asks questions
 * @property {(member: string) => Promise<{ waitingOnMe: Object[], asked: Object[] }>} [listQuestions] — optional: what the member owes and is waiting for
 * @property {(member: string) => Promise<MessageSummary[]>} listInbox
 * @property {(member: string, opts?: { to?: string[] }) => Promise<MessageSummary[]>} listSent
 * @property {(member: string) => Promise<MessageSummary[]>} listArchives
 * @property {(member: string, id: string) => Promise<void>} archiveMessage
 * @property {(member: string, id: string) => Promise<void>} unarchiveMessage
 */

import { FileMessagingAdapter } from './file.mjs';

/**
 * Create a messaging adapter based on configuration.
 * Currently only the file adapter ships; see teamos/docs/messages.md for the
 * protocol contract a future SMTP/IMAP adapter would implement.
 */
export async function createMessagingAdapter(adapterName, _config, teamDir) {
	switch (adapterName) {
		case 'file':
			return new FileMessagingAdapter(teamDir);
		default:
			throw new Error(`Unknown messaging adapter: ${adapterName}. Available: file`);
	}
}
