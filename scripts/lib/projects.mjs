/**
 * The Projects section of the cycle and chat prompts.
 *
 * `team/projects.json` is pasted into every prompt. With one project that is
 * fine; once the Linear copy (T3) adds about 40, the whole file would add
 * ~15 KB to every turn of every member. The prompt therefore shows one line
 * per project (code, name, status) and points at the file for descriptions
 * and milestones.
 *
 * A file that is not the expected shape is shown as it is, so a hand edit
 * that breaks the JSON never hides the projects from a member.
 */

export const PROJECTS_FILE_HINT = 'Descriptions and milestones: `team/projects.json` (read it when a project concerns you).';

const oneLine = (value) => String(value).replace(/\s+/g, ' ').trim();

/**
 * @param {string} text - raw content of team/projects.json ('' when missing)
 * @returns {string} the Projects section body
 */
export function summarizeProjects(text) {
	if (!text || !text.trim()) return '';
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text;
	}
	const projects = parsed?.projects;
	if (!Array.isArray(projects)) return text;
	if (projects.length === 0) return '_No projects._';

	const lines = projects.map((p) => {
		if (!p || typeof p !== 'object') return `- (unreadable entry: ${oneLine(JSON.stringify(p))})`;
		const code = p.code ? oneLine(p.code) : '(no code)';
		const name = p.name ? oneLine(p.name) : '(no name)';
		const status = p.status ? oneLine(p.status) : 'no status';
		return `- \`${code}\`: ${name} (${status})`;
	});
	return [...lines, '', PROJECTS_FILE_HINT].join('\n');
}
