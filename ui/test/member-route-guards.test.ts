import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseInlineList, serializeRoles, teamosApi } from '../src/server/api-plugin.js';

// Spec: inbox rework PR (pollen-bot docs/teamos-inbox-asks-pr.md) known limit 7, follow-up approved by Van 12/4.
// With a locked (proxy) identity:
// - state and schedule writes, and profile edits, take the per-message check: a person's only by that person or an
//   admin, an agent's by any signed-in member, a name outside the roster never;
// - creating or deleting a member, and changing a member's roles, type or e-mail, need the `admin` role (roles carry
//   admin, the e-mail decides who a sign-in is).
// Unlocked (localhost dev, the host's own requests) keeps the old behaviour.

const HEADER = 'tailscale-user-login';
const MEMBERS = [
	{ name: 'ivy', type: 'ai', email: 'ivy@example.test', roles: ['design'] },
	{ name: 'van', type: 'human', email: 'van@example.test', roles: ['developer'] },
	{ name: 'kris', type: 'human', email: 'kris@example.test', roles: ['sales'] },
	{ name: 'nate', type: 'human', email: 'nate@example.test', roles: ['architect', 'admin'] },
];
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

// van and ivy have the live format (`roles:` as a YAML block list, the way every live profile.md is written); kris and
// nate the inline form.
function profileMd(m: (typeof MEMBERS)[number]) {
	const roles = m.name === 'van' || m.name === 'ivy' ? `roles:\n${m.roles.map((r) => `  - ${r}`).join('\n')}` : `roles: [${m.roles.join(', ')}]`;
	return `---\nname: ${m.name}\ntitle: T\ndescription: D\ntype: ${m.type}\nactive: true\n${roles}\n---\n\nBody\n`;
}

async function setup(locked = true) {
	const teamDir = mkdtempSync(join(tmpdir(), 'member-route-guards-'));
	dirs.push(teamDir);
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: MEMBERS }));
	for (const m of MEMBERS) {
		mkdirSync(join(teamDir, 'members', m.name), { recursive: true });
		writeFileSync(join(teamDir, 'members', m.name, 'profile.md'), profileMd(m));
		writeFileSync(join(teamDir, 'members', m.name, 'state.md'), 'old');
	}
	const calls: string[] = [];
	const scheduleAdapter = {
		listEvents: async () => [],
		addEvent: async (n: string) => { calls.push(`add ${n}`); return { id: 'e1' }; },
		updateEvent: async (n: string, id: string) => { calls.push(`update ${n} ${id}`); },
		removeEvent: async (n: string, id: string) => { calls.push(`remove ${n} ${id}`); },
	};
	let handler: Handler | undefined;
	const plugin = teamosApi({
		teamDir,
		messagingAdapter: {} as never,
		messagingAdapterName: 'file',
		scheduleAdapter: scheduleAdapter as never,
		scheduleAdapterName: 'file',
		auth: locked ? { trustProxy: true, identityHeaders: [HEADER] } : { trustProxy: false },
	}) as unknown as { configureServer(s: unknown): void };
	plugin.configureServer({ middlewares: { use: (h: Handler) => { handler = h; } } });
	assert.ok(handler);
	const roster = () => JSON.parse(readFileSync(join(teamDir, 'members.json'), 'utf-8')).members as any[];
	const state = (n: string) => readFileSync(join(teamDir, 'members', n, 'state.md'), 'utf-8');
	return { teamDir, calls, roster, state, handler: handler as Handler };
}

async function call(handler: Handler, url: string, as: string | null, body = '{}', method = 'POST'): Promise<number> {
	let status = 0;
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
	const res = { writeHead: (s: number) => { status = s; }, end: () => {}, setHeader() {} };
	await handler(req, res, () => { status = -1; });
	return status;
}

const sameAccess = (m: (typeof MEMBERS)[number]) => JSON.stringify({ title: 'New title', type: m.type, active: true, roles: m.roles, description: 'D', body: 'B' });

test('state: another person gets 403 and the file is unchanged; the person, an admin, anyone on an agent may write', async () => {
	const { handler, state } = await setup();
	assert.equal(await call(handler, '/api/members/van/state', 'kris', '{"state":"x"}', 'PUT'), 403);
	assert.equal(state('van'), 'old');
	assert.equal(await call(handler, '/api/members/van/state', 'van', '{"state":"v"}', 'PUT'), 200);
	assert.equal(state('van'), 'v');
	assert.equal(await call(handler, '/api/members/van/state', 'nate', '{"state":"n"}', 'PUT'), 200);
	assert.equal(await call(handler, '/api/members/ivy/state', 'kris', '{"state":"k"}', 'PUT'), 200);
	assert.equal(state('ivy'), 'k');
});

test('state: a name outside the roster (encoded path) gets 403 and writes nothing', async () => {
	const { handler, teamDir, state } = await setup();
	for (const name of ['van%2F.', 'ivy%2F..%2Fvan', 'nobody']) {
		assert.equal(await call(handler, `/api/members/${name}/state`, 'kris', '{"state":"x"}', 'PUT'), 403, name);
	}
	assert.equal(state('van'), 'old');
	assert.equal(existsSync(join(teamDir, 'members', 'nobody')), false);
});

test('schedule add/edit/delete: another person gets 403 and the adapter is not called; the person and an admin may', async () => {
	const { handler, calls } = await setup();
	assert.equal(await call(handler, '/api/members/van/schedule', 'kris', '{"title":"x","time":"2030-01-01T00:00:00Z"}'), 403);
	assert.equal(await call(handler, '/api/members/van/schedule/e1', 'kris', '{"title":"y"}', 'PATCH'), 403);
	assert.equal(await call(handler, '/api/members/van/schedule/e1', 'kris', '', 'DELETE'), 403);
	assert.deepEqual(calls, []);
	assert.equal(await call(handler, '/api/members/van/schedule', 'kris', '', 'GET'), 200, 'reading stays open');
	assert.equal(await call(handler, '/api/members/van/schedule', 'van', '{"title":"x","time":"2030-01-01T00:00:00Z"}'), 201);
	assert.equal(await call(handler, '/api/members/van/schedule/e1', 'nate', '{"title":"y"}', 'PATCH'), 200);
	assert.equal(await call(handler, '/api/members/ivy/schedule/e1', 'kris', '', 'DELETE'), 200);
	assert.deepEqual(calls, ['add van', 'update van e1', 'remove ivy e1']);
});

test('profile: another person gets 403; the person may edit title and text when roles, type and e-mail stay', async () => {
	const { handler, teamDir } = await setup();
	const van = MEMBERS[1];
	assert.equal(await call(handler, '/api/members/van/profile', 'kris', sameAccess(van), 'PATCH'), 403);
	assert.match(readFileSync(join(teamDir, 'members/van/profile.md'), 'utf-8'), /title: T\n/);
	assert.equal(await call(handler, '/api/members/van/profile', 'van', sameAccess(van), 'PATCH'), 200);
	assert.match(readFileSync(join(teamDir, 'members/van/profile.md'), 'utf-8'), /title: New title/);
	assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', sameAccess(MEMBERS[0]), 'PATCH'), 200);
});

test('profile: changing roles, type or e-mail needs admin, even on your own entry or an agent', async () => {
	const { handler, roster } = await setup();
	const van = MEMBERS[1];
	const patches = [
		{ title: 'x', type: 'human', roles: ['developer', 'admin'] },
		{ title: 'x', type: 'ai', roles: van.roles },
		{ email: 'kris@example.test' },
	];
	for (const p of patches) {
		assert.equal(await call(handler, '/api/members/van/profile', 'van', JSON.stringify(p), 'PATCH'), 403, JSON.stringify(p));
	}
	assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', JSON.stringify({ email: 'kris@example.test' }), 'PATCH'), 403);
	assert.deepEqual(roster(), MEMBERS, 'roster unchanged');
	assert.equal(await call(handler, '/api/members/van/profile', 'van', JSON.stringify({ email: ' VAN@example.test ' }), 'PATCH'), 200, 'same e-mail after trim/lowercase is no change');
	assert.equal(await call(handler, '/api/members/van/profile', 'nate', JSON.stringify(patches[0]), 'PATCH'), 200);
	assert.deepEqual(roster().find((m) => m.name === 'van').roles, ['developer', 'admin']);
});

test('create and delete a member need admin', async () => {
	const { handler, roster, teamDir } = await setup();
	assert.equal(await call(handler, '/api/members/ivy', 'kris', '', 'DELETE'), 403);
	assert.equal(await call(handler, '/api/members/van', 'van', '', 'DELETE'), 403);
	assert.equal(await call(handler, '/api/members', 'kris', JSON.stringify({ name: 'mallory', title: 'x', roles: ['admin'] })), 403);
	assert.deepEqual(roster(), MEMBERS);
	assert.equal(existsSync(join(teamDir, 'members', 'ivy')), true);
	assert.equal(await call(handler, '/api/members/ivy', 'nate', '', 'DELETE'), 200);
	assert.deepEqual(roster().map((m) => m.name), ['van', 'kris', 'nate']);
});

test('unlocked (localhost dev): all of these work without a signed-in member, as before', async () => {
	const { handler, calls, roster } = await setup(false);
	assert.equal(await call(handler, '/api/members/van/state', null, '{"state":"x"}', 'PUT'), 200);
	assert.equal(await call(handler, '/api/members/van/schedule', null, '{"title":"x","time":"2030-01-01T00:00:00Z"}'), 201);
	assert.equal(await call(handler, '/api/members/van/profile', null, JSON.stringify({ roles: ['admin'] }), 'PATCH'), 200);
	assert.equal(await call(handler, '/api/members/ivy', null, '', 'DELETE'), 200);
	assert.deepEqual(calls, ['add van']);
	assert.equal(roster().length, 3);
});

async function getJson(handler: Handler, url: string, as: string): Promise<any> {
	let text = '';
	const headers: Record<string, string> = { host: 'dash:5173', [HEADER]: `${as}@example.test` };
	const req = { url, method: 'GET', headers, on() { return req; } };
	const res = { writeHead() {}, end: (t: string) => { text = t ?? ''; }, setHeader() {} };
	await handler(req, res, () => {});
	return JSON.parse(text);
}

test('profile editor round trip on a block-list profile: roles read as a list, a non-admin save passes, nothing is lost', async () => {
	const { handler, teamDir, roster } = await setup();
	const detail = await getJson(handler, '/api/members/van', 'van');
	assert.deepEqual(detail.profile.meta.roles, ['developer'], 'block list read as a list');
	const m = detail.profile.meta;
	// What MemberDetail.svelte saveProfile sends.
	const save = JSON.stringify({ title: 'New', type: m.type, active: m.active !== false, roles: m.roles, description: m.description, body: detail.profile.body });
	assert.equal(await call(handler, '/api/members/van/profile', 'van', save, 'PATCH'), 200);
	const md = readFileSync(join(teamDir, 'members/van/profile.md'), 'utf-8');
	assert.match(md, /^roles: \[developer\]$/m);
	assert.doesNotMatch(md, /^\s+- /m, 'the old block-list lines are gone');
	assert.deepEqual(roster().find((x) => x.name === 'van').roles, ['developer'], 'members.json roles kept');
	assert.deepEqual((await getJson(handler, '/api/members/van', 'van')).profile.meta.roles, ['developer']);
});

test('profile: roles in another order are no change; a line break in a field is refused (400) and writes nothing', async () => {
	const { handler, teamDir } = await setup();
	assert.equal(await call(handler, '/api/members/nate/profile', 'nate', JSON.stringify({ roles: ['admin', 'architect'] }), 'PATCH'), 200);
	const before = readFileSync(join(teamDir, 'members/ivy/profile.md'), 'utf-8');
	for (const p of [{ title: 'x\nmodel: other' }, { description: 'x\r\neffort: high' }, { roles: ['design\nadmin'] }]) {
		assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', JSON.stringify(p), 'PATCH'), 400, JSON.stringify(p));
	}
	assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', JSON.stringify({ roles: 'admin' }), 'PATCH'), 400);
	assert.equal(readFileSync(join(teamDir, 'members/ivy/profile.md'), 'utf-8'), before);
	assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', JSON.stringify({ title: 'Cost $& more' }), 'PATCH'), 200);
	assert.match(readFileSync(join(teamDir, 'members/ivy/profile.md'), 'utf-8'), /^title: Cost \$& more$/m);
});

test('profile: an e-mail stored with capitals in members.json is no change when sent back lower-case', async () => {
	const { handler, teamDir } = await setup();
	const manifest = JSON.parse(readFileSync(join(teamDir, 'members.json'), 'utf-8'));
	manifest.members.find((x: any) => x.name === 'van').email = 'Van@Example.test';
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify(manifest));
	assert.equal(await call(handler, '/api/members/van/profile', 'van', JSON.stringify({ email: 'van@example.test' }), 'PATCH'), 200);
});

test('profile: a non-string field or a non-boolean active is refused (400) and writes nothing; multi-line body is fine', async () => {
	const { handler, teamDir } = await setup();
	const before = readFileSync(join(teamDir, 'members/ivy/profile.md'), 'utf-8');
	for (const p of [{ title: ['x\nmodel: other'] }, { description: { a: 1 } }, { active: 'true\nmodel: other' }, { type: 'robot' }, { email: 5 }, { body: ['x'] }, [1]]) {
		assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', JSON.stringify(p), 'PATCH'), 400, JSON.stringify(p));
	}
	assert.equal(readFileSync(join(teamDir, 'members/ivy/profile.md'), 'utf-8'), before);
	assert.equal(await call(handler, '/api/members/ivy/profile', 'kris', JSON.stringify({ active: false, body: 'line 1\nline 2' }), 'PATCH'), 200);
});

test('profile editor round trip with empty roles and a role holding a comma: a non-admin save passes', async () => {
	const { handler, teamDir, roster } = await setup();
	const manifest = JSON.parse(readFileSync(join(teamDir, 'members.json'), 'utf-8'));
	manifest.members.find((x: any) => x.name === 'kris').roles = [];
	manifest.members.find((x: any) => x.name === 'van').roles = ['sales, east', 'dev'];
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify(manifest));
	writeFileSync(join(teamDir, 'members/kris/profile.md'), '---\nname: kris\ntitle: T\ndescription: D\ntype: human\nactive: true\nroles: []\n---\n\nBody\n');
	writeFileSync(join(teamDir, 'members/van/profile.md'), '---\nname: van\ntitle: T\ndescription: D\ntype: human\nactive: true\nroles: ["sales, east", dev]\n---\n\nBody\n');
	for (const who of ['kris', 'van']) {
		const m = (await getJson(handler, `/api/members/${who}`, who)).profile.meta;
		assert.deepEqual(m.roles, roster().find((x) => x.name === who).roles, who);
		const save = JSON.stringify({ title: 'New', type: m.type, active: m.active !== false, roles: m.roles, description: m.description, body: 'B' });
		assert.equal(await call(handler, `/api/members/${who}/profile`, who, save, 'PATCH'), 200, who);
		assert.deepEqual((await getJson(handler, `/api/members/${who}`, who)).profile.meta.roles, roster().find((x) => x.name === who).roles, `${who} after save`);
	}
});

test('serializeRoles and parseInlineList round-trip awkward roles (backslash, leading quote, comma, empty)', () => {
	const cases = [[], ['a'], ['a', 'b'], ['x y\\', 'z'], ['a\\ b'], ['"q'], ["'q'"], ['sales, east', 'dev'], ['say "hi"'], [''], ['', 'a']];
	for (const roles of cases) {
		const text = serializeRoles(roles);
		assert.deepEqual(parseInlineList(text.slice(1, -1)), roles, text);
	}
});
