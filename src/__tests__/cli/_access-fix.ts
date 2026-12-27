/**
 * What the tests of the access message share (`access-fix.test.ts`, `access-fix-random.test.ts`): derive a project, do
 * what the message says the way a person does, and compare who has what with what it said.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadContext } from '../../cli/shared/context';
import { projectAccess } from '../../cli/shared/project-access';
import type { ProjectAccess } from '../../derived/access';

export const ENTITY = (name: string, extra = '') => `entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  title: { type: string, required: true }\n${extra}`;

/** Derive the project of `config` and `entities`, in a folder that is gone again after. */
export async function derive(config: string, entities: Record<string, string>, installed: string[] = []): Promise<ProjectAccess> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'access-fix-'));
	try {
		fs.mkdirSync(path.join(root, 'entities'));
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), config);
		for (const [name, text] of Object.entries(entities)) fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), text);
		for (const file of installed) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), '');
		}
		return await projectAccess(await loadContext({ cwd: root, skipDetection: true }));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

export type Way = 'grant' | 'nobody';

/** What a person does with the message: find the way, and put each group of lines where it says. Their editor keeps the file's line endings. */
export function paste(source: string, message: string, way: Way): string {
	const [grant, nobody] = message.split(/\nOr say that no role has them[^\n]*\n/) as [string, string | undefined];
	const lines = (way === 'grant' ? grant : nobody!).split('\n');
	const text = source.replaceAll('\r\n', '\n').split('\n');
	for (let i = 0; i < lines.length; i++) {
		const place = /^In codegen\.config\.yaml, (?:after line (\d+), in .*|line (\d+) becomes|lines (\d+) to (\d+) become):$/.exec(lines[i]!);
		if (!place) continue;
		const from = i + 2; // the place, an empty line, then the lines
		const until = lines.indexOf('', from) === -1 ? lines.length : lines.indexOf('', from);
		const pasted = lines.slice(from, until);
		const [, after, only, first, last] = place.map((n) => (n === undefined ? undefined : Number(n)));
		if (after !== undefined) text.splice(after, 0, ...pasted);
		else text.splice((only ?? first)! - 1, only !== undefined ? 1 : last! - first! + 1, ...pasted);
	}
	return text.join(source.includes('\r\n') ? '\r\n' : '\n');
}

export const comments = (text: string) => (text.match(/#.*$/gm) ?? []).map((c) => c.replace(/\r$/, ''));

/** Permissions by who has them. */
type By = Record<string, string[]>;

const sorted = (by: Map<string, Set<string>>): By => Object.fromEntries([...by].map(([who, permissions]) => [who, [...permissions].sort()]));

/** What each role has after and hadn't before. */
export const difference = (before: ProjectAccess, after: ProjectAccess): By =>
	sorted(
		new Map(
			after.table.roles
				.map((r) => [r.name, new Set(r.permissions.filter((p) => !before.table.roles.find((b) => b.name === r.name)?.permissions.includes(p)))] as const)
				.filter(([, gained]) => gained.size > 0),
		),
	);

/** Where the message has no list to name, who gets the lines is whoever a person gives them to. */
export const WHOEVER = 'whoever gets them';

/**
 * The same as the message has it, from its words alone: under each place its lines and what they cover, then who has
 * them, then what else a role gets.
 */
export function said(text: string, before: ProjectAccess): By {
	const by = new Map<string, Set<string>>();
	const add = (who: string, permissions: string[]) => by.set(who, new Set([...(by.get(who) ?? []), ...permissions]));
	const grant = text.split(/\nOr say that no role has them/)[0]!;
	for (const place of grant.split(/^In codegen\.config\.yaml, /m).slice(1)) {
		// A line that is printed again holds what was there already.
		const printed = [...place.matchAll(/\{ ?entity: (\w+), actions: \[(.*?)\] ?\}/g)]
			.flatMap(([, entity, actions]) => actions!.split(', ').map((a) => `${entity}.${a}`))
			.filter((p) => before.fix!.ungranted.includes(p));
		const covered = [...place.matchAll(/^They cover (.*?) too: /gm)].flatMap(([, permissions]) => permissions!.split(', '));
		const roles = place.startsWith('in the grants of a role') ? [WHOEVER] : (/^The roles? (.*?) then ha/m.exec(place)?.[1]!.split(/, | and /) ?? []);
		for (const role of roles) add(role, [...printed, ...covered]);
		for (const [, who, permissions] of place.matchAll(/^(\w+|Whoever gets them) then also has (.*?): /gm)) {
			add(who === 'Whoever gets them' ? WHOEVER : who!, permissions!.split(', '));
		}
	}
	return sorted(by);
}
