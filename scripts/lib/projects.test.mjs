import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROJECTS_FILE_HINT, summarizeProjects } from './projects.mjs';

// Spec: docs re-plan T3 point 5 — the prompt shows projects.json as one line per project (code, name, status).

test('one line per project with code, name and status, then the file hint', () => {
	const text = JSON.stringify({
		projects: [
			{ code: 'renewals', name: 'Renewals automation', status: 'active', description: 'long text '.repeat(200), milestones: [{ title: 'x' }] },
			{ code: 'agm-training', name: 'AGM Training', status: 'paused' },
		],
	});
	const out = summarizeProjects(text);
	assert.equal(out, ['- `renewals`: Renewals automation (active)', '- `agm-training`: AGM Training (paused)', '', PROJECTS_FILE_HINT].join('\n'));
	assert.ok(!out.includes('long text'));
	assert.ok(!out.includes('title'));
});

test('forty projects stay small', () => {
	const projects = Array.from({ length: 40 }, (_, i) => ({ code: `p${i}`, name: `Project ${i}`, status: 'active', description: 'd'.repeat(300) }));
	const out = summarizeProjects(JSON.stringify({ projects }));
	assert.equal(out.split('\n').filter((l) => l.startsWith('- ')).length, 40);
	assert.ok(Buffer.byteLength(out) < 2000);
});

test('missing fields and newlines in names', () => {
	const out = summarizeProjects(JSON.stringify({ projects: [{ name: 'A\nB  C' }, { code: 'x' }, null] }));
	const lines = out.split('\n');
	assert.equal(lines[0], '- `(no code)`: A B C (no status)');
	assert.equal(lines[1], '- `x`: (no name) (no status)');
	assert.equal(lines[2], '- (unreadable entry: null)');
});

test('empty file, empty list', () => {
	assert.equal(summarizeProjects(''), '');
	assert.equal(summarizeProjects('  \n'), '');
	assert.equal(summarizeProjects('{"projects":[]}'), '_No projects._');
});

test('broken JSON or another shape is shown as it is', () => {
	assert.equal(summarizeProjects('{"projects": [ oops'), '{"projects": [ oops');
	assert.equal(summarizeProjects('[1,2]'), '[1,2]');
	assert.equal(summarizeProjects('{"other":1}'), '{"other":1}');
});
