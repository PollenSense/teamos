import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileMessagingAdapter } from './lib/messaging/file.mjs';

// Spec: inbox rework plan (pollen-bot docs/teamos-inbox-rework-plan-2026-11-25.md) point 6b, undo line: "one-line
// release command": away off from the shell delivers every held ask with the one FYI summary; --check only reads.

const SCRIPT = fileURLToPath(new URL('./away-release.mjs', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function workspace() {
	const root = mkdtempSync(join(tmpdir(), 'away-release-'));
	dirs.push(root);
	mkdirSync(join(root, 'team'));
	writeFileSync(join(root, 'team', 'members.json'), JSON.stringify({ members: [{ name: 'ivy', type: 'ai' }, { name: 'van', type: 'human' }] }));
	return { root, adapter: new FileMessagingAdapter(join(root, 'team')) };
}
const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8' });
const inboxIds = async (adapter, m) => (await adapter.listInbox(m)).map((e) => e.id);

test('releases held asks with one summary; --check reads without changing anything', async () => {
	const { root, adapter } = workspace();
	await adapter.setAway('van', true);
	const ask = await adapter.sendMessage({
		from: 'ivy', to: ['van'], subject: 'Palette', body: 'Meadow or Sky?',
		questions: [{ text: 'Meadow or Sky?', options: ['Meadow', 'Sky'], recommend: 1 }],
	});
	const chk = run('--workspace', root, 'van', '--check');
	assert.equal(chk.status, 0, chk.stderr);
	assert.match(chk.stdout, /^van: away since \S+, held 1\n$/);
	assert.equal((await adapter.awayState('van')).held, 1, '--check changed nothing');
	assert.ok(!(await inboxIds(adapter, 'van')).includes(ask.id));

	const rel = run('--workspace', root, 'van');
	assert.equal(rel.status, 0, rel.stderr);
	assert.match(rel.stdout, new RegExp(`^van: away off \\(was on\\), released 1: ${ask.id}; summary \\S+\\n$`));
	assert.ok(!rel.stdout.includes('Meadow'), 'no message text in the output');
	assert.deepEqual(await adapter.awayState('van'), { away: null, held: 0 });
	const inbox = await inboxIds(adapter, 'van');
	assert.ok(inbox.includes(ask.id));
	assert.equal(inbox.length, 2, 'the ask plus one summary');

	const again = run('--workspace', root, 'van');
	assert.equal(again.status, 0);
	assert.equal(again.stdout, 'van: away off (was off), released 0\n');
});

test('exit 1 for a missing argument, an unknown member or an agent', () => {
	const { root } = workspace();
	assert.equal(run('--workspace', root).status, 1);
	assert.equal(run('van').status, 1);
	assert.equal(run('--workspace', root, 'nobody').status, 1);
	assert.equal(run('--workspace', root, 'ivy').status, 1);
});

test('an ask that cannot be read is reported as still held, with exit 2; run again to deliver it', async () => {
	const { root, adapter } = workspace();
	await adapter.setAway('van', true);
	const ask = await adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'S', body: 'b', expectsReply: true });
	const path = adapter._messagePath(ask.id);
	const saved = (await import('node:fs')).readFileSync(path, 'utf8');
	rmSync(path);
	mkdirSync(path);
	const rel = run('--workspace', root, 'van');
	assert.equal(rel.status, 2, rel.stderr);
	assert.equal(rel.stdout, `van: away off (was on), released 0; still held 1 (unreadable, run again): ${ask.id}\n`);
	rmSync(path, { recursive: true });
	writeFileSync(path, saved);
	const again = run('--workspace', root, 'van');
	assert.equal(again.status, 0, again.stderr);
	assert.match(again.stdout, new RegExp(`released 1: ${ask.id}; summary \\S+\\n$`));
});
