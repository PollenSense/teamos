import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { teamosApi } from '../src/server/api-plugin.js';

// Spec: inbox rework plan (pollen-bot docs/teamos-inbox-rework-plan-2026-11-25.md) point 3: GET
// /api/members/:name/attention answers { needs: rows } from the adapter, 404 for a member not in members.json,
// 501 when the adapter has no attention list.

const teamDir = mkdtempSync(join(tmpdir(), 'attention-route-'));
writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: [{ name: 'ana', type: 'human' }] }));
after(() => rmSync(teamDir, { recursive: true, force: true }));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

function handlerFor(messagingAdapter: object): Handler {
	let handler: Handler | undefined;
	const plugin = teamosApi({
		teamDir,
		messagingAdapter: messagingAdapter as never,
		messagingAdapterName: 'file',
		scheduleAdapter: {} as never,
		scheduleAdapterName: 'file',
		auth: { trustProxy: false },
	}) as unknown as { configureServer(s: unknown): void };
	plugin.configureServer({ middlewares: { use: (h: Handler) => { handler = h; } } });
	assert.ok(handler);
	return handler;
}

async function call(handler: Handler, url: string, method = 'GET'): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t ?? ''; }, setHeader() {} };
	await handler({ url, method, headers: { host: 'dash:5173' } }, res, () => { status = -1; });
	return { status, body: text ? JSON.parse(text) : undefined };
}

test('501 when the adapter has no attention list', async () => {
	const r = await call(handlerFor({}), '/api/members/ana/attention');
	assert.equal(r.status, 501);
	assert.match(r.body.error, /attention/);
});

test('answers the adapter rows for the member under needs', async () => {
	const rows = [{ kind: 'card', askId: 'm1', q: 'q1', from: 'bot', subject: 's', text: 't', since: '', overdue: false, messageId: 'm1' }];
	let asked: string | undefined;
	const r = await call(handlerFor({ attention: async (m: string) => { asked = m; return rows; } }), '/api/members/ana/attention');
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { needs: rows });
	assert.equal(asked, 'ana');
});

test('404 for a member not in members.json, and the adapter is not asked', async () => {
	let called = false;
	const r = await call(handlerFor({ attention: async () => { called = true; return []; } }), '/api/members/zed/attention');
	assert.equal(r.status, 404);
	assert.equal(called, false);
});

test('only GET is served', async () => {
	let called = false;
	const r = await call(handlerFor({ attention: async () => { called = true; return []; } }), '/api/members/ana/attention', 'POST');
	assert.notEqual(r.status, 200);
	assert.equal(called, false);
});

// Point 4: POST /api/members/:name/attention/skip with { askId, q? } calls the adapter's skipAsk.

function reqWithBody(url: string, body: string) {
	const listeners: Record<string, (x?: unknown) => void> = {};
	const req = {
		url,
		method: 'POST',
		headers: { host: 'dash:5173', 'content-type': 'application/json' },
		on(ev: string, fn: (x?: unknown) => void) {
			listeners[ev] = fn;
			if (ev === 'end') queueMicrotask(() => { listeners.data?.(Buffer.from(body)); listeners.end?.(); });
			return req;
		},
	};
	return req;
}

async function post(handler: Handler, url: string, body: string): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t ?? ''; }, setHeader() {} };
	await handler(reqWithBody(url, body), res, () => { status = -1; });
	return { status, body: text ? JSON.parse(text) : undefined };
}

test('skip passes member, askId and q to the adapter and answers its result', async () => {
	let got: unknown[] = [];
	const h = handlerFor({ skipAsk: async (...a: unknown[]) => { got = a; return { skipped: true, messageId: 'f1' }; } });
	const r = await post(h, '/api/members/ana/attention/skip', JSON.stringify({ askId: 'm1', q: 'q2' }));
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { skipped: true, messageId: 'f1' });
	assert.deepEqual(got, ['ana', 'm1', 'q2']);
	await post(h, '/api/members/ana/attention/skip', JSON.stringify({ askId: 'm2' }));
	assert.deepEqual(got, ['ana', 'm2', undefined]);
});

test('skip: 400 on a bad body, 404 for an unknown member, 501 without skipAsk; adapter not called', async () => {
	let called = false;
	const h = handlerFor({ skipAsk: async () => { called = true; return { skipped: true }; } });
	assert.equal((await post(h, '/api/members/ana/attention/skip', 'not json')).status, 400);
	assert.equal((await post(h, '/api/members/ana/attention/skip', JSON.stringify({ q: 'q1' }))).status, 400);
	assert.equal((await post(h, '/api/members/ana/attention/skip', JSON.stringify({ askId: 'm1', q: 3 }))).status, 400);
	assert.equal((await post(h, '/api/members/zed/attention/skip', JSON.stringify({ askId: 'm1' }))).status, 404);
	assert.equal(called, false);
	assert.equal((await post(handlerFor({}), '/api/members/ana/attention/skip', JSON.stringify({ askId: 'm1' }))).status, 501);
});
