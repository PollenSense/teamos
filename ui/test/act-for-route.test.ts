import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { teamosApi } from '../src/server/api-plugin.js';

// Spec: inbox rework review (pollen-bot docs/teamos-inbox-rework-differential-2026-12-03.md) finding 7. The three
// new POST routes act for a person: Skip sends an FYI from them, the away switch holds their asks, archive-thread
// moves their mail. With a locked (proxy) identity only that person, or a member with the `admin` role, may call
// them; anyone else gets 403 and nothing changes. Unlocked (localhost dev, the host's own requests) is unchanged.
// Runs the routes against the real file adapter in a scratch team folder.

const HEADER = 'tailscale-user-login';
const MEMBERS = [
	{ name: 'ivy', type: 'ai', email: 'ivy@example.test' },
	{ name: 'van', type: 'human', email: 'van@example.test' },
	{ name: 'kris', type: 'human', email: 'kris@example.test' },
	{ name: 'nate', type: 'human', email: 'nate@example.test', roles: ['architect', 'admin'] },
];
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

async function setup(locked = true) {
	const teamDir = mkdtempSync(join(tmpdir(), 'act-for-route-'));
	dirs.push(teamDir);
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: MEMBERS }));
	const { FileMessagingAdapter } = await import(new URL('../../scripts/lib/messaging/file.mjs', import.meta.url).href);
	const adapter = new FileMessagingAdapter(teamDir);
	const { FileTasksAdapter } = await import(new URL('../../scripts/lib/tasks/file.mjs', import.meta.url).href);
	const tasks = new FileTasksAdapter(teamDir);
	let handler: Handler | undefined;
	const plugin = teamosApi({
		teamDir,
		messagingAdapter: adapter as never,
		messagingAdapterName: 'file',
		scheduleAdapter: {} as never,
		scheduleAdapterName: 'file',
		tasks: tasks as never,
		auth: locked ? { trustProxy: true, identityHeaders: [HEADER] } : { trustProxy: false },
	}) as unknown as { configureServer(s: unknown): void };
	plugin.configureServer({ middlewares: { use: (h: Handler) => { handler = h; } } });
	assert.ok(handler);
	return { adapter, handler: handler as Handler };
}

async function call(handler: Handler, url: string, as: string | null, body = '{}', method = 'POST'): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const headers: Record<string, string> = { host: 'dash:5173', 'content-type': 'application/json' };
	if (as) headers[HEADER] = `${as}@example.test`;
	const req = {
		url,
		method,
		headers,
		on(ev: string, fn: (x?: unknown) => void) {
			if (ev === 'data') queueMicrotask(() => fn(Buffer.from(body)));
			if (ev === 'end') queueMicrotask(() => queueMicrotask(() => fn()));
			return req;
		},
	};
	const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t ?? ''; }, setHeader() {} };
	await handler(req, res, () => { status = -1; });
	return { status, body: text ? JSON.parse(text) : undefined };
}

const inboxIds = async (adapter: any, m: string) => (await adapter.listInbox(m)).map((e: { id: string }) => e.id);
const ask = (adapter: any) =>
	adapter.sendMessage({
		from: 'ivy', to: ['van'], subject: 'Palette', body: 'Meadow or Sky?',
		questions: [{ text: 'Meadow or Sky?', options: ['Meadow', 'Sky'], recommend: 1 }],
	});

test('skip: another person gets 403, no FYI is sent and the ask stays; the person themself may skip', async () => {
	const { adapter, handler } = await setup();
	const sent = await ask(adapter);
	const body = JSON.stringify({ askId: sent.id, q: 'q1' });
	const refused = await call(handler, '/api/members/van/attention/skip', 'kris', body);
	assert.equal(refused.status, 403);
	assert.deepEqual(await inboxIds(adapter, 'ivy'), [], 'no skip FYI reached the asker');
	assert.equal((await call(handler, '/api/members/van/attention', 'van', '', 'GET')).body.needs.length, 1);
	const ok = await call(handler, '/api/members/van/attention/skip', 'van', body);
	assert.equal(ok.status, 200);
	assert.equal(ok.body.skipped, true);
});

test('away: another person gets 403 and the switch stays off; GET stays readable; the person themself may switch', async () => {
	const { handler } = await setup();
	assert.equal((await call(handler, '/api/members/van/away', 'kris', '{"on":true}')).status, 403);
	const read = await call(handler, '/api/members/van/away', 'kris', '', 'GET');
	assert.equal(read.status, 200);
	assert.deepEqual(read.body, { away: null, held: 0 });
	const ok = await call(handler, '/api/members/van/away', 'van', '{"on":true}');
	assert.equal(ok.status, 200);
	assert.equal(typeof ok.body.away?.since, 'string');
});

test('archive thread: another person gets 403 and the inbox is untouched; the person themself may archive', async () => {
	const { adapter, handler } = await setup();
	const sent = await ask(adapter);
	const url = `/api/members/van/threads/${encodeURIComponent(sent.id)}/archive`;
	assert.equal((await call(handler, url, 'kris')).status, 403);
	assert.deepEqual(await inboxIds(adapter, 'van'), [sent.id]);
	const ok = await call(handler, url, 'van');
	assert.equal(ok.status, 200);
	assert.deepEqual(ok.body.archived, [sent.id]);
});

test('a member with the admin role may act for another person on all three routes', async () => {
	const { adapter, handler } = await setup();
	const sent = await ask(adapter);
	assert.equal((await call(handler, '/api/members/van/away', 'nate', '{"on":false}')).status, 200);
	assert.equal((await call(handler, '/api/members/van/attention/skip', 'nate', JSON.stringify({ askId: sent.id, q: 'q1' }))).status, 200);
	assert.equal((await call(handler, `/api/members/van/threads/${encodeURIComponent(sent.id)}/archive`, 'nate')).status, 200);
});

test('an agent identity cannot act for a person either', async () => {
	const { handler } = await setup();
	assert.equal((await call(handler, '/api/members/van/away', 'ivy', '{"on":true}')).status, 403);
});

test('unlocked (localhost dev, no proxy identity): the routes work without a signed-in member, as before', async () => {
	const { adapter, handler } = await setup(false);
	const sent = await ask(adapter);
	assert.equal((await call(handler, '/api/members/van/away', null, '{"on":false}')).status, 200);
	assert.equal((await call(handler, '/api/members/van/attention/skip', null, JSON.stringify({ askId: sent.id, q: 'q1' }))).status, 200);
	assert.equal((await call(handler, `/api/members/van/threads/${encodeURIComponent(sent.id)}/archive`, null)).status, 200);
});

// Second review finding 2: the per-message routes. Asks are derived from the inbox, so another person moving or
// deleting someone's mail would drop their asks with no Skip FYI. A person's mailbox and todos: only that person or
// an admin. An agent's: any signed-in member (people run the agents from the dashboard).

test('per-message routes on a person: another person gets 403 and nothing moves', async () => {
	const { adapter, handler } = await setup();
	const sent = await ask(adapter);
	const id = encodeURIComponent(sent.id);
	assert.equal((await call(handler, `/api/members/van/inbox/${id}/archive`, 'kris')).status, 403);
	assert.equal((await call(handler, `/api/members/van/inbox/${id}`, 'kris', '', 'DELETE')).status, 403);
	assert.equal((await call(handler, `/api/members/van/pins/${id}`, 'kris')).status, 403);
	assert.equal((await call(handler, `/api/members/van/pins/${id}`, 'kris', '', 'DELETE')).status, 403);
	assert.equal((await call(handler, '/api/tasks/van', 'kris', '{"title":"t","priority":"later"}')).status, 403);
	assert.deepEqual(await inboxIds(adapter, 'van'), [sent.id]);
	assert.equal((await call(handler, '/api/members/van/attention', 'van', '', 'GET')).body.needs.length, 1);
	assert.equal((await call(handler, `/api/members/van/inbox/${id}/archive`, 'van')).status, 200);
	assert.deepEqual(await inboxIds(adapter, 'van'), []);
	assert.equal((await call(handler, `/api/members/van/archives/${id}/unarchive`, 'kris')).status, 403);
	assert.equal((await call(handler, `/api/members/van/archives/${id}`, 'kris', '', 'DELETE')).status, 403);
	assert.equal((await adapter.listArchives('van')).length, 1, 'still in the archive');
	assert.equal((await call(handler, `/api/members/van/archives/${id}/unarchive`, 'van')).status, 200);
	assert.deepEqual(await inboxIds(adapter, 'van'), [sent.id]);
});

test('per-message routes: an admin may act on a person; any signed-in member on an agent', async () => {
	const { adapter, handler } = await setup();
	const sent = await ask(adapter);
	assert.equal((await call(handler, `/api/members/van/pins/${encodeURIComponent(sent.id)}`, 'nate')).status, 200);
	const toIvy = await adapter.sendMessage({ from: 'van', to: ['ivy'], subject: 'Hi', body: 'Note', fyi: true });
	const ivyId = encodeURIComponent(toIvy.id);
	assert.equal((await call(handler, `/api/members/ivy/inbox/${ivyId}/archive`, 'kris')).status, 200);
	assert.deepEqual(await inboxIds(adapter, 'ivy'), []);
	assert.equal((await call(handler, '/api/tasks/ivy', 'kris', '{"title":"t","priority":"later"}')).status, 200);
	assert.equal((await call(handler, `/api/members/ivy/archives/${ivyId}/unarchive`, 'kris')).status, 200);
});

test('per-message routes unlocked (localhost dev): work without a signed-in member, as before', async () => {
	const { adapter, handler } = await setup(false);
	const sent = await ask(adapter);
	assert.equal((await call(handler, `/api/members/van/inbox/${encodeURIComponent(sent.id)}/archive`, null)).status, 200);
	assert.equal((await call(handler, '/api/tasks/van', null, '{"title":"t","priority":"later"}')).status, 200);
});

test('per-message routes: a name that is no member (e.g. an encoded "van/.") gets 403 (tasks: 404) and touches nothing', async () => {
	const { adapter, handler } = await setup();
	const sent = await ask(adapter);
	const id = encodeURIComponent(sent.id);
	for (const name of ['van%2F.', 'ivy%2F..%2Fvan', 'nobody']) {
		assert.equal((await call(handler, `/api/members/${name}/inbox/${id}/archive`, 'kris')).status, 403, name);
		assert.equal((await call(handler, `/api/tasks/${name}`, 'kris', '{"title":"t","priority":"later"}')).status, 404, name);
	}
	assert.deepEqual(await inboxIds(adapter, 'van'), [sent.id]);
});
