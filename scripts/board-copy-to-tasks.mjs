#!/usr/bin/env node
/**
 * Copy the Linear archive (`team/board/`) into TeamOS tasks, once (plan T3). Every issue becomes one task in its
 * owner's todo file (open) or done file (finished), or in the shared Unassigned files when nobody on the team owns it;
 * the projects the issues name are added to `projects.json`. Rules per issue: `scripts/lib/board-copy/map.mjs`.
 *
 *   node scripts/board-copy-to-tasks.mjs --workspace <repo root> [--apply] [--members <members.json>]
 *
 * Without `--apply` this is the dry run: it reads everything, checks the plan, prints counts and writes nothing.
 * `--apply` writes. A second run is refused: every copied task carries its `linearId`, and the copy stops when any
 * issue of the archive is already on a task.
 *
 * Run it with member cycles paused: maintenance also rewrites `projects.json`. If an apply stops part-way (a lock
 * timeout, a full disk), it names the owners written and the owner it was writing. The owner it was writing may be
 * partly written (open tasks without the finished ones): finish or undo that owner by hand, then run it again; owners
 * written in full are skipped and the rest are written.
 *
 * Prints counts only: no title, text or address. Exit 0 ok, 1 refused or a write failed, 2 usage.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BoardStore, boardConfig } from './lib/board/index.mjs';
import { CopyError, applyCopy, formatPlan, planCopy, readArchive, readExisting } from './lib/board-copy/copy.mjs';
import { loadConfig } from './lib/config.mjs';
import { FileTasksAdapter } from './lib/tasks/file.mjs';

function usage(message) {
	if (message) process.stderr.write(`${message}\n`);
	process.stderr.write('usage: board-copy-to-tasks.mjs --workspace <dir> [--apply] [--members <file>]\n');
	process.exit(2);
}

const args = process.argv.slice(2);
const opt = {};
let apply = false;
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === '--apply') apply = true;
	else if (['--workspace', '--members'].includes(a) && args[i + 1]) opt[a.slice(2)] = args[++i];
	else usage(`unknown argument "${a}"`);
}
if (!opt.workspace) usage('--workspace is required');

const workspace = resolve(opt.workspace);
const teamDir = join(workspace, 'team');
const config = await loadConfig(workspace);
const board = boardConfig(config, workspace);
if (!board.on) usage(`the board module is off: ${board.reason}`);

let membersFile;
try {
	membersFile = JSON.parse(readFileSync(opt.members ? resolve(opt.members) : join(teamDir, 'members.json'), 'utf8'));
} catch (err) {
	usage(`cannot read members.json: ${err.code ?? 'not valid JSON'}`);
}
if (!Array.isArray(membersFile?.members)) usage('members.json has no "members" list');
const memberNames = new Set(membersFile.members.filter((m) => m && typeof m.name === 'string' && m.active !== false).map((m) => m.name));

try {
	const store = new BoardStore({ dir: board.dir, lockDir: board.lockDir, dryRun: true });
	const archive = await readArchive(store, board.dir);
	process.stdout.write(`archive read: issues ${archive.issues.length}, projects ${archive.projects.length}\n`);
	const existing = await readExisting(teamDir, memberNames);
	const plan = planCopy(archive, { memberNames, existing });
	process.stdout.write(`${formatPlan(plan)}\n`);
	if (!apply) {
		process.stdout.write('dry run: nothing written (add --apply to write)\n');
		process.exit(0);
	}
	const written = await applyCopy(plan, { teamDir, adapter: new FileTasksAdapter(teamDir) });
	process.stdout.write(`applied: ${plan.newProjects.length} project(s), ${written.length} owner file pair(s) written\n`);
} catch (err) {
	if (Array.isArray(err.written)) {
		const names = err.written.map((o) => (o === '_unassigned' ? 'Unassigned' : o));
		process.stderr.write(`written before the stop: ${names.length ? names.join(', ') : 'none'}\n`);
		if (err.inProgress !== undefined) {
			const who = err.inProgress === '_unassigned' ? 'Unassigned' : err.inProgress;
			process.stderr.write(`may be partly written: ${who}; finish or undo by hand before rerunning\n`);
		}
		process.stderr.write('run again to finish the rest\n');
	}
	if (err instanceof CopyError) {
		process.stderr.write(`refused (${err.code}): ${err.message}\n`);
		process.exit(1);
	}
	process.stderr.write(`failed: ${err.code ?? ''} ${err.message}\n`);
	process.exit(1);
}
