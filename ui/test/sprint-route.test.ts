import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { teamosApi } from '../src/server/api-plugin.js';

// Spec: sprint view plan (pollen-bot docs/teamos-sprint-view-plan-2026-11-30.md) step (b): GET /api/board/sprint
// answers the reader's view, 400 for a bad query, 501 when the board is off.

const teamDir = mkdtempSync(join(tmpdir(), 'sprint-route-'));
writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: [] }));
after(() => rmSync(teamDir, { recursive: true, force: true }));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

function handlerFor(sprint?: { read(p: URLSearchParams): Promise<unknown> }): Handler {
	let handler: Handler | undefined;
	const plugin = teamosApi({
		teamDir,
		messagingAdapter: {} as never,
		messagingAdapterName: 'file',
		scheduleAdapter: {} as never,
		scheduleAdapterName: 'file',
		auth: { trustProxy: false },
		sprint,
	}) as unknown as { configureServer(s: unknown): void };
	plugin.configureServer({ middlewares: { use: (h: Handler) => { handler = h; } } });
	assert.ok(handler);
	return handler;
}

async function get(handler: Handler, url: string): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t; }, setHeader() {} };
	await handler({ url, method: 'GET', headers: { host: 'dash:5173' } }, res, () => { status = -1; });
	return { status, body: text ? JSON.parse(text) : undefined };
}

test('501 when the board is off', async () => {
	const r = await get(handlerFor(), '/api/board/sprint');
	assert.equal(r.status, 501);
	assert.match(r.body.error, /board/);
});

test('passes the query to the reader and answers its view', async () => {
	let seen: URLSearchParams | undefined;
	const r = await get(handlerFor({ read: async (p) => { seen = p; return { rows: [], totals: { active: 0 } }; } }), '/api/board/sprint?person=ana,bot&days=21');
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { rows: [], totals: { active: 0 } });
	assert.equal(seen?.get('person'), 'ana,bot');
	assert.equal(seen?.get('days'), '21');
});

test('a 400 from the reader reaches the client as 400', async () => {
	const fail = Object.assign(new Error('days must be a whole number from 1 to 90'), { status: 400 });
	const r = await get(handlerFor({ read: async () => { throw fail; } }), '/api/board/sprint?days=0');
	assert.equal(r.status, 400);
	assert.match(r.body.error, /days/);
});

test('only GET is served', async () => {
	let called = false;
	const h = handlerFor({ read: async () => { called = true; return {}; } });
	let status = 0;
	const res = { writeHead: (s: number) => { status = s; }, end() {}, setHeader() {} };
	await h({ url: '/api/board/sprint', method: 'DELETE', headers: { host: 'dash:5173' } }, res, () => {});
	assert.notEqual(status, 200);
	assert.equal(called, false, 'the reader is never asked for anything but a GET');
});
