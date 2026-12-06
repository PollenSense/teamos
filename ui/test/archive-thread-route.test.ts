import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { teamosApi } from '../src/server/api-plugin.js';

// Spec: inbox rework plan (pollen-bot docs/teamos-inbox-rework-plan-2026-11-25.md) point 5: "Archive takes the
// whole thread. One button archives every message of the thread in the person's inbox. Open asks stay as rows in
// Needs you (archive cannot hide them). A new message that needs the person brings the thread back to the inbox."
// Runs the route against the real file adapter in a scratch team folder.

const MEMBERS = [
	{ name: 'ivy', type: 'ai' },
	{ name: 'van', type: 'human' },
];
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

async function setup() {
	const teamDir = mkdtempSync(join(tmpdir(), 'archive-thread-'));
	dirs.push(teamDir);
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: MEMBERS }));
	const { FileMessagingAdapter } = await import(new URL('../../scripts/lib/messaging/file.mjs', import.meta.url).href);
	const adapter = new FileMessagingAdapter(teamDir);
	let handler: Handler | undefined;
	const plugin = teamosApi({
		teamDir,
		messagingAdapter: adapter as never,
		messagingAdapterName: 'file',
		scheduleAdapter: {} as never,
		scheduleAdapterName: 'file',
		auth: { trustProxy: false },
	}) as unknown as { configureServer(s: unknown): void };
	plugin.configureServer({ middlewares: { use: (h: Handler) => { handler = h; } } });
	assert.ok(handler);
	return { adapter, handler: handler as Handler };
}

async function call(handler: Handler, url: string, method = 'POST'): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const req = {
		url,
		method,
		headers: { host: 'dash:5173', 'content-type': 'application/json' },
		on(ev: string, fn: (x?: unknown) => void) {
			if (ev === 'data') queueMicrotask(() => fn(Buffer.from('{}')));
			if (ev === 'end') queueMicrotask(() => queueMicrotask(() => fn()));
			return req;
		},
	};
	const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t ?? ''; }, setHeader() {} };
	await handler(req, res, () => { status = -1; });
	return { status, body: text ? JSON.parse(text) : undefined };
}

const tick = () => new Promise((r) => setTimeout(r, 3));
const inboxIds = async (adapter: any, m: string) => (await adapter.listInbox(m)).map((e: { id: string }) => e.id);

async function threeMessageThread(adapter: any) {
	const root = await adapter.sendMessage({
		from: 'ivy', to: ['van'], subject: 'Palette', body: 'Meadow or Sky?',
		questions: [{ text: 'Meadow or Sky?', options: ['Meadow', 'Sky'], recommend: 1 }],
	});
	await tick();
	const second = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Re: Palette', body: 'more', replyTo: root.id });
	await tick();
	const third = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Re: Palette', body: 'more', replyTo: second.id });
	await tick();
	const other = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Other topic', body: 'x', fyi: true });
	return { root, second, third, other };
}

test('archives every inbox message of the thread, and only that thread', async () => {
	const { adapter, handler } = await setup();
	const { root, second, third, other } = await threeMessageThread(adapter);
	await adapter.archiveMessage('van', second.id); // already archived: left alone, not an error
	const r = await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`);
	assert.equal(r.status, 200);
	assert.deepEqual(new Set(r.body.archived), new Set([root.id, third.id]));
	assert.deepEqual(await inboxIds(adapter, 'van'), [other.id]);
	const archived = (await adapter.listArchives('van')).map((e: { id: string }) => e.id);
	for (const id of [root.id, second.id, third.id]) assert.ok(archived.includes(id), id);
});

test('the open card stays on the attention list after the archive', async () => {
	const { adapter, handler } = await setup();
	const { root } = await threeMessageThread(adapter);
	await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`);
	const rows = await adapter.attention('van');
	assert.deepEqual(rows.map((x: { askId: string; q?: string }) => `${x.askId}#${x.q}`), [`${root.id}#q1`]);
});

test('a new message in the thread brings it back to the inbox', async () => {
	const { adapter, handler } = await setup();
	const { root, third } = await threeMessageThread(adapter);
	await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`);
	await tick();
	const back = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Re: Palette', body: 'Ship Friday?', replyTo: third.id, expectsReply: true });
	assert.ok((await inboxIds(adapter, 'van')).includes(back.id));
	const t = (await call(handler, '/api/members/van/threads', 'GET')).body.find((x: { id: string }) => x.id === root.id);
	assert.equal(t.inboxCount, 1);
});

test('404 for an unknown member or a thread the member does not have; GET is not served', async () => {
	const { adapter, handler } = await setup();
	const { root } = await threeMessageThread(adapter);
	const unknown = await call(handler, `/api/members/zed/threads/${encodeURIComponent(root.id)}/archive`);
	assert.equal(unknown.status, 404);
	assert.match(unknown.body.error, /Unknown member/);
	assert.equal((await call(handler, '/api/members/van/threads/nope/archive')).status, 404);
	assert.notEqual((await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`, 'GET')).status, 200);
	assert.equal((await inboxIds(adapter, 'van')).length, 4);
});

test('a failed inbox read answers 503 and archives nothing', async () => {
	const { adapter, handler } = await setup();
	const { root } = await threeMessageThread(adapter);
	const before = await inboxIds(adapter, 'van');
	const realList = adapter.listInbox.bind(adapter);
	const realSections = adapter.inboxSections.bind(adapter);
	const realStrict = adapter.inboxIdsStrict.bind(adapter);
	adapter.listInbox = async () => { throw new Error('disk'); };
	adapter.inboxSections = async () => { throw new Error('disk'); };
	adapter.inboxIdsStrict = async () => { throw new Error('disk'); };
	const r = await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`);
	adapter.listInbox = realList;
	adapter.inboxSections = realSections;
	adapter.inboxIdsStrict = realStrict;
	assert.equal(r.status, 503);
	assert.deepEqual(await inboxIds(adapter, 'van'), before);
});

test('a malformed inbox file answers 503 and archives nothing (CodeRabbit #29 round 4)', async () => {
	const { adapter, handler } = await setup();
	const { root } = await threeMessageThread(adapter);
	const inboxFile = join(adapter.teamDir, 'members', 'van', 'inbox.json');
	for (const broken of ['{"items": [', '{"note": "no items"}']) {
		writeFileSync(inboxFile, broken);
		const r = await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`);
		assert.equal(r.status, 503, broken);
		assert.equal(readFileSync(inboxFile, 'utf-8'), broken, 'the broken file is left as it was');
		assert.deepEqual((await adapter.listArchives('van')).map((e: { id: string }) => e.id), [], 'nothing archived');
	}
});

test('the thread is grouped from the strict read: a later failed inbox read cannot drop replies (CodeRabbit #29 round 5)', async () => {
	const { adapter, handler } = await setup();
	// Van starts the thread (his sent box), Ivy's two replies exist only in his inbox.
	const root = await adapter.sendMessage({ from: 'van', to: ['ivy'], subject: 'Palette', body: 'Meadow or Sky?' });
	await tick();
	const r1 = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Re: Palette', body: 'Sky', replyTo: root.id });
	await tick();
	const r2 = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'Re: Palette', body: 'or Meadow', replyTo: r1.id });
	const realList = adapter.listInbox.bind(adapter);
	const realSections = adapter.inboxSections.bind(adapter);
	// The strict read succeeds; every later inbox read fails and would fall back to an empty inbox.
	adapter.listInbox = async () => { throw new Error('disk'); };
	adapter.inboxSections = async () => { throw new Error('disk'); };
	const r = await call(handler, `/api/members/van/threads/${encodeURIComponent(root.id)}/archive`);
	adapter.listInbox = realList;
	adapter.inboxSections = realSections;
	assert.equal(r.status, 200);
	assert.deepEqual(new Set(r.body.archived), new Set([r1.id, r2.id]));
	assert.deepEqual(await inboxIds(adapter, 'van'), []);
});

test('a member with no inbox file yet: the strict read is an empty inbox, not an error', async () => {
	const { adapter } = await setup();
	assert.deepEqual(await adapter.inboxIdsStrict('van'), []);
});
