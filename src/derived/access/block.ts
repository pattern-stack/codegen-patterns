/**
 * The `access:` block as text (ADR-049 §4): what `project init` writes, and what an app with no block is given to paste
 * (ACCESS-2c-1). One function, so the two can't differ. Written as text, not through the YAML stringifier, so each line
 * reads as the sentence it is and carries its comment.
 */

import { SCAFFOLD_GRANT_SET, systemRole } from './own-work.js';
import { SYSTEM_ROLE } from '../../../runtime/access/names.js';

/** The context the scaffold's grants cover: an entity that says `context: work` is in it. */
export const SCAFFOLD_CONTEXT = 'work';

export interface AccessBlockInput {
	/** What the one grant set lets somebody do, in plain words. */
	about: string;
	/** Its grant lines, each as YAML (`grantLine`). None: no grant set, and roles that hold nothing yet. */
	grants: readonly string[];
	/** Permissions no role gets, in groups, each under its note. */
	nobody?: readonly { note: readonly string[]; permissions: readonly string[] }[];
}

/** One grant line as it is written: `{ entity: invoice, actions: [read, create] }`. */
export function grantLine(on: { entity: string } | { context: string }, actions: readonly string[]): string {
	const [key, name] = Object.entries(on)[0]!;
	return `{ ${key}: ${name}, actions: [${actions.join(', ')}] }`;
}

/** `access:` with one grant set, three roles for people and `system` for the app's own work. */
export function accessBlockYaml(input: AccessBlockInput): string {
	const groups = (input.nobody ?? []).filter((g) => g.permissions.length > 0);
	const set = input.grants.length > 0 ? SCAFFOLD_GRANT_SET : null;
	const system = systemRole(set);
	return [
		'# Who can do what (ADR-049). A permission is <entity>.<action>. A role is granted permissions here; a service checks a',
		'# permission, never a role. `codegen project access` prints the resolved table and where each grant comes from.',
		'access:',
		'  # The role of an actor whose way in names none.',
		'  default_role: member',
		...(set === null ? [] : ['  grant_sets:', `    ${set}:`, `      about: ${input.about}`, '      grants:', ...input.grants.map((line) => `        - ${line}`)]),
		'  roles:',
		'    member:',
		'      about: Does the work.',
		`      grants: [${set ?? ''}]`,
		'    admin:',
		'      about: Runs the app. Has what a member has until you grant it more.',
		'      includes: [member]',
		'    owner:',
		'      about: Owns the app. Has what an admin has until you grant it more.',
		'      includes: [admin]',
		`    ${SYSTEM_ROLE}:`,
		`      about: ${system.about}`,
		`      grants: ${system.grants}`,
		...(groups.length > 0 ? ['  nobody:'] : []),
		...groups.flatMap((g) => [...g.note.map((n) => `    # ${n}`), ...g.permissions.map((p) => `    - ${p}`)]),
	].join('\n');
}
