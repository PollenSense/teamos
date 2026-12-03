import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildToolsPromptSection } from './util.mjs';

// PollenSense inbox rework (review finding 9): the prompt text must match what the server does.
// `resolves` is refused and `default`/`defaultBy` are stored but never acted on, so the prompt must not
// tell agents to pass `resolves` or present a default as something that goes ahead.

test('the tools prompt does not tell agents to pass `resolves`, and says a default is not acted on', () => {
	const text = buildToolsPromptSection('member').join('\n');
	const send = text.split('\n').find((l) => l.startsWith('- **send_message**'));
	assert.ok(send, 'send_message line present');
	assert.doesNotMatch(send, /pass `resolves`/);
	assert.match(send, /stored but not acted on/);
	assert.match(send, /nothing goes ahead on silence/);
});
