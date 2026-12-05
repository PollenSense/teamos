import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { teamosApi } from '../src/server/api-plugin.js';

// Spec: inbox rework plan (pollen-bot docs/teamos-inbox-rework-plan-2026-11-25.md) point 6b and Van's inma q4
// ("the server holds while away"): a person can switch away on and off from the dashboard; while on, new asks to
// them are held; off delivers every held ask with one FYI summary. People only. Runs the route against the real
// file adapter in a scratch team folder.

const MEMBERS = [
	{ name: 'ivy', type: 'ai' },
	{ name: 'van', type: 'human' },
];
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

async function setup() {
	const teamDir = mkdtempSync(join(tmpdir(), 'away-route-'));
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

async function call(handler: Handler, url: string, method: string, body = '{}'): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const req = {
		url,
		method,
		headers: { host: 'dash:5173', 'content-type': 'application/json' },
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

test('GET reads the switch: off and nothing held at first', async () => {
	const { handler } = await setup();
	const r = await call(handler, '/api/members/van/away', 'GET');
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { away: null, held: 0 });
});

test('POST on holds a new ask; GET counts it; POST off delivers it with one summary', async () => {
	const { adapter, handler } = await setup();
	const on = await call(handler, '/api/members/van/away', 'POST', '{"on":true}');
	assert.equal(on.status, 200);
	assert.equal(typeof on.body.away?.since, 'string');
	const sent = await ask(adapter);
	assert.ok(!(await inboxIds(adapter, 'van')).includes(sent.id), 'held, not in the inbox');
	const state = await call(handler, '/api/members/van/away', 'GET');
	assert.equal(state.body.held, 1);
	assert.equal(typeof state.body.away?.since, 'string');
	const off = await call(handler, '/api/members/van/away', 'POST', '{"on":false}');
	assert.equal(off.status, 200);
	assert.equal(off.body.away, null);
	assert.deepEqual(off.body.released, [sent.id]);
	assert.equal(typeof off.body.summaryId, 'string');
	const inbox = await inboxIds(adapter, 'van');
	assert.ok(inbox.includes(sent.id));
	assert.ok(inbox.includes(off.body.summaryId));
	assert.deepEqual((await call(handler, '/api/members/van/away', 'GET')).body, { away: null, held: 0 });
});

test('refuses a body without a boolean `on`', async () => {
	const { handler } = await setup();
	for (const body of ['{}', '{"on":"true"}', '{"on":1}', 'not json']) {
		const r = await call(handler, '/api/members/van/away', 'POST', body);
		assert.equal(r.status, 400, body);
	}
	assert.deepEqual((await call(handler, '/api/members/van/away', 'GET')).body, { away: null, held: 0 });
});

test('404 for an unknown member; 400 for an agent (people only)', async () => {
	const { handler } = await setup();
	assert.equal((await call(handler, '/api/members/nobody/away', 'GET')).status, 404);
	assert.equal((await call(handler, '/api/members/nobody/away', 'POST', '{"on":true}')).status, 404);
	assert.equal((await call(handler, '/api/members/ivy/away', 'POST', '{"on":true}')).status, 400);
});
