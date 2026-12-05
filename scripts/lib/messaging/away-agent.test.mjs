import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileMessagingAdapter } from './file.mjs';
import { withProject, withServer } from './mcp-test-helper.mjs';

// The away switch over the real MCP server (PollenSense, plan point 6b): an agent's ask to an away person comes back
// as `held`; `urgent: true` delivers it anyway; anything but a boolean is refused.

const MEMBERS = [
	{ name: 'ivy', type: 'ai' },
	{ name: 'van', type: 'human' },
];

test('send_message and supersede_message offer `urgent` and say when it is for', () =>
	withProject(
		(dir) =>
			withServer(dir, async ({ call }) => {
				const { result } = await call('tools/list', {});
				const byName = Object.fromEntries(result.tools.map((t) => [t.name, t]));
				for (const tool of ['send_message', 'supersede_message']) {
					const prop = byName[tool].inputSchema.properties.urgent;
					assert.equal(prop.type, 'boolean', tool);
					assert.match(prop.description, /outage, an exposed credential or a deadline within days/, tool);
					// Review finding 9: no MCP tool reads another member's away state, so the text must not ask for that.
					assert.doesNotMatch(prop.description, /read whether they are away/, tool);
					assert.match(prop.description, /`held`/, tool);
				}
			}, 'ivy'),
		MEMBERS,
	));

test('an ask to an away person is held; urgent delivers it; supersede reports held too; a non-boolean is refused', () =>
	withProject(async (dir) => {
		const adapter = new FileMessagingAdapter(join(dir, 'team'));
		await adapter.setAway('van', true);
		await withServer(
			dir,
			async ({ tool }) => {
				const ask = await tool('send_message', { to: ['van'], subject: 'Wording', body: 'Two sentences, please.', expectsReply: true });
				assert.equal(ask.isError, false, ask.text);
				assert.deepEqual(ask.json.held, ['van']);

				const fyi = await tool('send_message', { to: ['van'], subject: 'Done', body: 'Finished.', fyi: true });
				assert.equal(fyi.json.held, undefined, 'an FYI is never held');

				const urgent = await tool('send_message', { to: ['van'], subject: 'Outage', body: 'The API is down.', expectsReply: true, urgent: true });
				assert.equal(urgent.json.held, undefined, 'urgent is delivered');
				assert.equal((await tool('read_message', { id: urgent.json.id })).json.urgent, true);

				const next = await tool('supersede_message', { supersedes: [ask.json.id], to: ['van'], body: 'Three sentences, please.', expectsReply: true });
				assert.equal(next.isError, false, next.text);
				assert.deepEqual(next.json.held, ['van']);

				const bad = await tool('send_message', { to: ['van'], subject: 'Bad', body: 'x', expectsReply: true, urgent: 'yes' });
				assert.ok(bad.isError || bad.error, 'a string urgent is refused');
			},
			'ivy',
		);
		const inbox = (await adapter.listInbox('van')).map((m) => m.subject);
		assert.ok(inbox.includes('Outage') && inbox.includes('Done'));
		assert.equal(inbox.length, 2, 'the two held asks (the first and its replacement) stay out of the inbox');
	}, MEMBERS));
