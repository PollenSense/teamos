#!/usr/bin/env node
/**
 * Away switch release (PollenSense; inbox rework plan point 6b): turn a person's away switch off from the command
 * line and deliver everything held for them, with the same one FYI summary the dashboard sends. This is the undo when
 * the dashboard is not at hand, or after the away feature is backed out while asks were still held.
 *
 * Usage:
 *   node teamos/scripts/away-release.mjs --workspace <project root> <member>          # release (exit 2: some still held, run again)
 *   node teamos/scripts/away-release.mjs --workspace <project root> <member> --check  # read only: away? how many held?
 *
 * Prints counts and ids only, never message text. Exit 1 on a usage error, an unknown member or an agent.
 */

import { join, resolve } from 'node:path';
import { FileMessagingAdapter } from './lib/messaging/file.mjs';

function usage(msg) {
	process.stderr.write(`away-release: ${msg}\nusage: away-release.mjs --workspace <project root> <member> [--check]\n`);
	process.exit(1);
}

const args = process.argv.slice(2);
let workspace;
let member;
let check = false;
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === '--workspace' && args[i + 1]) workspace = args[++i];
	else if (a === '--check') check = true;
	else if (!a.startsWith('--') && !member) member = a;
	else usage(`unknown argument "${a}"`);
}
if (!workspace || !member) usage('--workspace and a member name are required');

const adapter = new FileMessagingAdapter(join(resolve(workspace), 'team'));
try {
	const before = await adapter.awayState(member);
	if (check) {
		process.stdout.write(`${member}: away ${before.away ? `since ${before.away.since}` : 'off'}, held ${before.held}\n`);
		process.exit(0);
	}
	const out = await adapter.setAway(member, false);
	process.stdout.write(`${member}: away off (was ${before.away ? 'on' : 'off'}), released ${out.released.length}`);
	process.stdout.write(out.released.length ? `: ${out.released.join(' ')}; summary ${out.summaryId}` : '');
	// Review finding 5: an ask that could not be read stays held; exit 2 so a script notices, and a rerun delivers it.
	if (out.kept?.length) {
		process.stdout.write(`; still held ${out.kept.length} (unreadable, run again): ${out.kept.join(' ')}\n`);
		process.exit(2);
	}
	process.stdout.write('\n');
} catch (err) {
	usage(err.message);
}
