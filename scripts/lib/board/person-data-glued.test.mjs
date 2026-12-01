import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactText, scanText } from './person-data.mjs';

// Devon, 11/18 (TeamOS todo nx4w): an address glued to the one before it by `_ - . + %` was missed, and the scan then read the
// earlier domain as a local part, so `u1@` (and on longer chains whole addresses) stayed in the synced text. Every address is
// invented.

const ACUTE = String.fromCharCode(0x0301);
const chain = (k, sep, domain = 'outside.example.invalid') => Array.from({ length: k }, (_, i) => `u${i}@${domain}`).join(sep);

for (const sep of ['_', '-', '.', '+', '%']) {
	test(`addresses joined by ${JSON.stringify(sep)}: every one is found and no at-sign is left (2 to 6 addresses)`, () => {
		for (let k = 2; k <= 6; k++) {
			const r = redactText(chain(k, sep));
			assert.equal(r.emails, k, `${k} joined by ${sep}`);
			// Only labels and joining characters are left (with `-` the first domain may end one label early: the hyphen-letter
			// rule keeps `invalid-u1` together, so `.invalid-u1@...` is read as the next address; nothing of either stays).
			assert.match(r.text, /^\[email\](?:[._%+-]\[email\])*$/, `${k} joined by ${sep}: ${r.text}`);
			assert.equal(r.text.split('[email]').length - 1, k);
			assert.equal(scanText(chain(k, sep)).emails, k);
		}
	});
}

test('a dot join with a letters-only local part is two addresses, not a longer domain and a stray at-sign', () => {
	assert.equal(redactText('jo@example.org.bob@example.net').text, '[email].[email]');
	assert.equal(redactText('a@example.org.bob@pollensense.com').text, '[email].bob@pollensense.com');
});

test('our own address glued after an outside one is counted, not redacted', () => {
	const r = redactText('jo@example.org_sales@pollensense.com');
	assert.deepEqual([r.text, r.emails, r.internalEmails], ['[email]_sales@pollensense.com', 1, 1]);
});

test('a number in quotes between two of our addresses is still a number', () => {
	const r = redactText("x@pollensense.com'555-010-0199'sales@pollensense.com");
	assert.equal(r.text, "x@pollensense.com'[phone]'sales@pollensense.com");
	assert.deepEqual([r.emails, r.internalEmails, r.phones], [0, 2, 1]);
});

test('a number right after a chain ending in our own address is still a number', () => {
	assert.equal(redactText('jo@example.org_+u1@pollenwise.com+555-010-0199').text, '[email]_+u1@pollenwise.com[phone]');
});

test('glued after an apostrophe or a mark, and with non-ASCII local parts', () => {
	assert.equal(redactText(`jo@example.org'bo@example.net`).text, `[email]'[email]`);
	assert.equal(redactText(`jo@example.org${ACUTE}_bo@example.net`).text, "[email]_[email]"); // the mark belongs to the last label
	assert.equal(redactText('josé@example.org_üß@example.net').text, '[email]_[email]');
});

test('a file name before the address keeps its separator and stays', () => {
	assert.equal(redactText('photo@2x.png_jane@outside.example.invalid').text, 'photo@2x.png_[email]');
});

test('the unglued cases do not change', () => {
	assert.equal(redactText('jo@example.org bo@example.net').text, '[email] [email]');
	assert.equal(redactText('jo@example.org, sales@pollensense.com').text, '[email], sales@pollensense.com');
	assert.equal(redactText('_jo@example.org').text, '[email]');
});

test('an outside address followed directly by an at-sign is still redacted (independent review)', () => {
	for (const [text, want] of [
		['jo@example.org@', '[email]@'],
		['(jo@example.org@)', '([email]@)'],
		['jo@example.org%40', '[email]%40'],
		['jo@example.org&#64;x', '[email]&#64;x'],
		['ssh jo@example.org@bastion.example.org', 'ssh [email]@bastion.example.org'],
		['jo@example.org@bo@example.invalid', '[email]@[email]'],
	]) {
		assert.equal(redactText(text).text, want, JSON.stringify(text));
		assert.equal(scanText(text).flagged, true, JSON.stringify(text));
	}
});

test('the shorter-domain rule holds for a later address and inside a chain', () => {
	assert.equal(redactText('jo@example.org then a@example.org.bob@example.net').text, '[email] then [email].[email]');
	assert.equal(redactText('jo@example.org_bo@example.net.al@example.invalid').text, '[email]_[email].[email]');
});

test('a longer outside domain that runs into an at-sign is not shortened to one of ours (CodeRabbit on #25)', () => {
	const r = redactText('jo@pollensense.com.net@');
	assert.deepEqual([r.text, r.emails, r.internalEmails], ['[email]@', 1, 0]);
	assert.equal(redactText('jo@pollensense.com.net@x').text, '[email]@x');
	assert.equal(redactText('a@x.org.bob@y.org').text, '[email].[email]'); // the rest is a glued address: shortened
});

test('our own glued address keeps a number that ends its local part (CodeRabbit on #25)', () => {
	const r = redactText('jo@example.org_sales.555-010-0199@pollensense.com');
	assert.deepEqual([r.text, r.emails, r.internalEmails, r.phones], ['[email]_sales.555-010-0199@pollensense.com', 1, 1, 0]);
	assert.equal(redactText(`x@pollensense.com${String.fromCharCode(0x2019)}555-010-0199${String.fromCharCode(0x2019)}sales@pollensense.com`).text,
		`x@pollensense.com${String.fromCharCode(0x2019)}[phone]${String.fromCharCode(0x2019)}sales@pollensense.com`);
});

test('a number touching the at-sign of our glued address after a quote stays too', () => {
	assert.equal(redactText("jo@example.org'sales.555-010-0199@pollensense.com").text, "[email]'sales.555-010-0199@pollensense.com");
});

test('in the quoted-number case the domain of our address is still not scanned for numbers', () => {
	assert.equal(redactText("x@pollensense.com'555-010-0199'sales@555-010-0199.pollensense.com").text,
		"x@pollensense.com'[phone]'sales@555-010-0199.pollensense.com");
});

test('a number joined before letters inside our glued address is still a number (independent review)', () => {
	assert.equal(redactText("jo@example.org'555-010-0199+bo@pollensense.com").text, "[email]'[phone]+bo@pollensense.com");
	assert.equal(redactText("jo@example.org'555-010-0199.bo@pollensense.com").text, "[email]'[phone].bo@pollensense.com");
	assert.equal(redactText("jo@example.org.555-010-0199''bo@pollensense.com").text, "[email].[phone]''bo@pollensense.com");
});

test('an outside domain cut down to one of ours before a real address is redacted, not kept (independent review)', () => {
	const r = redactText('jo@pollensense.com.net@example.org');
	assert.deepEqual([r.text, r.emails, r.internalEmails], ['[email].[email]', 2, 0]);
	assert.equal(redactText('jo@pollensense.com.org@x.net').text, '[email].[email]');
	assert.equal(redactText('z-9@pollenwise.com.jo@example.org').text, '[email].[email]'); // same shape, `.jo` a country
	assert.equal(redactText('a.b@pollensense.com.bob@pollenwise.com').text, '[email].bob@pollenwise.com'); // both ours: the first is over-redacted (known limit)
});

// CodeRabbit on #25, round 12 (11/30). Every address is invented.
test('a shorter reading that ends like a file name is still redacted when the longer one does not', () => {
	assert.equal(redactText('jo@example.js.net@outside.org').text, '[email].[email]');
	assert.equal(redactText('a@x.org.js@y.net').text, '[email].[email]');
	// both readings end in a file extension: the file name stays, the address after it does not
	assert.equal(redactText('icon@2x.png.gif@y.net').text, 'icon@2x.png.[email]');
	assert.equal(redactText('see icon@2x.png and report.js').text, 'see icon@2x.png and report.js');
});

test('an ambiguous split (`local@` glued in front of an address) redacts both readings', () => {
	const r = redactText('jo@example.org-bo@example.net');
	assert.deepEqual([r.text, r.emails, r.internalEmails], ['[email]', 2, 0]);
	// the address after the fragment looks like ours, but the run is ambiguous: it is not kept
	const ours = redactText('see jo@example.org-bo@pollensense.com now');
	assert.deepEqual([ours.text, ours.emails, ours.internalEmails], ['see [email] now', 2, 0]);
	// documented limit, unchanged: a number glued by a hyphen is read as part of the domain run
	assert.equal(redactText('jo@example.org-555-010-0199').text, 'jo@example.org-555-010-0199');
	// a fragment never reaches back into the match before it
	assert.equal(redactText('a@example.org b@c@example.net').text, '[email] [email]');
	assert.equal(scanText('jo@example.org-bo@example.net').emails, 2);
});

test('a hyphen chain of three or more: every fragment goes, no at-sign is left', () => {
	assert.equal(redactText('u1@example.org-u2@example.org-u3@example.net').text, '[email]');
	assert.equal(redactText('x_y@pollensense.com-u1@pollensense.com-x_y@pollensense.com').text, '[email]');
});

test('a file name with a local@ fragment glued in front is redacted with it; a plain file name is not', () => {
	assert.equal(redactText('jo@example.org-icon@2x.png').text, '[email]');
	// two file names joined by a hyphen read the same way: over-redacted, accepted (an ambiguous split redacts both)
	assert.equal(redactText('see icon@2x.png-logo@3x.png').text, 'see [email]');
	assert.equal(redactText('see icon@2x.png, logo@3x.png').text, 'see icon@2x.png, logo@3x.png');
});
