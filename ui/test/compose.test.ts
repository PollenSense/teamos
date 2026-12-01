import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { composeHref, prefillRecipients, relinkRecipients } from '../src/lib/compose.js';

const MEMBERS = [
	{ name: 'van', active: true },
	{ name: 'cy', active: true },
	{ name: 'Ivy', active: true },
	{ name: 'old', active: false },
];

describe('compose links', () => {
	it('no name is an empty message; names go in the To line, encoded, comma separated', () => {
		assert.equal(composeHref(), '#/compose');
		assert.equal(composeHref(''), '#/compose');
		assert.equal(composeHref([]), '#/compose');
		assert.equal(composeHref('cy'), '#/compose?to=cy');
		assert.equal(composeHref(['cy', 'ivy']), '#/compose?to=cy,ivy');
		assert.equal(composeHref(' cy '), '#/compose?to=cy');
		assert.equal(composeHref('a b'), '#/compose?to=a%20b');
	});

	it('the To line from a link: active members only, once each, in order, any letter case', () => {
		assert.deepEqual(prefillRecipients({ to: 'cy' }, MEMBERS), ['cy']);
		assert.deepEqual(prefillRecipients({ to: 'cy,ivy,cy' }, MEMBERS), ['cy', 'Ivy']);
		assert.deepEqual(prefillRecipients({ to: 'CY, nobody ,old' }, MEMBERS), ['cy'], 'unknown and inactive names are dropped');
		assert.deepEqual(prefillRecipients({}, MEMBERS), []);
		assert.deepEqual(prefillRecipients({ to: '' }, MEMBERS), []);
		assert.deepEqual(prefillRecipients({ to: ',,' }, MEMBERS), []);
		assert.deepEqual(prefillRecipients({ to: 'cy' }, []), []);
	});

	it('an exact name wins; another letter case matches only when exactly one member does', () => {
		const twins = [
			{ name: 'cy', active: true },
			{ name: 'Cy', active: true },
			{ name: 'Ivy', active: true },
			{ name: 'Old', active: true },
			{ name: 'old', active: false },
		];
		assert.deepEqual(prefillRecipients({ to: 'cy' }, twins), ['cy'], 'exact, not the later member of the same name');
		assert.deepEqual(prefillRecipients({ to: 'Cy' }, twins), ['Cy']);
		assert.deepEqual(prefillRecipients({ to: 'cy,Cy' }, twins), ['cy', 'Cy'], 'both, each once');
		assert.deepEqual(prefillRecipients({ to: 'CY' }, twins), [], 'two members match in another case: ambiguous, dropped');
		assert.deepEqual(prefillRecipients({ to: 'ivy' }, twins), ['Ivy'], 'one member matches in another case');
		assert.deepEqual(prefillRecipients({ to: 'Old' }, twins), ['Old']);
		assert.deepEqual(
			prefillRecipients({ to: 'old' }, twins),
			[],
			'the inactive member of exactly that name is meant: no active namesake in another case',
		);
		assert.deepEqual(prefillRecipients({ to: 'OLD' }, twins), ['Old'], 'no exact name: the one active case match');
	});

	it('a new link while the page stays open replaces the To line only if the person has not edited it', () => {
		assert.deepEqual(relinkRecipients(['cy'], ['cy'], { to: 'van' }, MEMBERS), ['van'], 'untouched: follows the link');
		assert.deepEqual(relinkRecipients([], [], { to: 'van' }, MEMBERS), ['van'], 'empty page, then a link');
		assert.deepEqual(relinkRecipients(['cy'], ['cy'], {}, MEMBERS), [], 'back to a plain compose link: empty');
		assert.deepEqual(relinkRecipients(['van', 'cy'], ['cy', 'van'], { to: 'Ivy' }, MEMBERS), ['Ivy'], 'order does not count');
		assert.equal(relinkRecipients(['cy', 'van'], ['cy'], { to: 'Ivy' }, MEMBERS), null, 'a name added by hand stays');
		assert.equal(relinkRecipients([], ['cy'], { to: 'Ivy' }, MEMBERS), null, 'a name removed by hand stays removed');
		assert.equal(relinkRecipients(['van'], ['cy'], { to: 'Ivy' }, MEMBERS), null, 'a name swapped by hand stays');
	});

	it('a link made by composeHref reads back to the same names', () => {
		const href = composeHref(['van', 'cy']);
		const query = Object.fromEntries(new URLSearchParams(href.split('?')[1]));
		assert.deepEqual(prefillRecipients(query, MEMBERS), ['van', 'cy']);
	});
});
