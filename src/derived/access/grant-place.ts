/**
 * Where an entity's missing grants go (ACCESS-2c-1): of the lists of grants that may have them, the one that names the most
 * of these actions already, on something else.
 *
 * Who a list reaches is never read from its name. The caller derives the table again with the line in the list, and says
 * what each role has then and hadn't before (`Gains`): so a list two sets share by an anchor, an include, and a base that
 * passes a grant on to its kinds all count.
 *
 * 1. The default role is who somebody is when nothing is known about them. A list that gives it anything loses as soon as
 *    another list is there that somebody works with (`works`), also when that one gives more than was asked for.
 * 2. A list that gives only what is missing beats one that gives more: a base's line can reach a kind that was kept back.
 * 3. Then the score.
 *
 * With no default role nobody says who is least known, so between lists of different roles nothing is chosen, and the
 * lists come back with their roles, for the message to say why.
 */

import { SYSTEM_ROLE } from '../../../runtime/access/names.js';
import type { AccessConfig, GrantLine } from '../../schema/codegen-config.schema.js';
import type { AccessEntity, Tick } from './types.js';

/** What each role has with an edit made, and hadn't without it. */
export type Gains = readonly Tick[];

/** Where the lines go; or no place, and the lists of different roles there is no choosing between: none when no role is granted anything. */
export type GrantPlace = { path: string[] } | { path: null; between: { path: string[]; roles: string[] }[] };

/** One list of grants in the config: `['access', 'grant_sets', 'do_the_work', 'grants']`. */
interface GrantList {
	path: string[];
	lines: GrantLine[];
	gains: Gains;
}

/** What a list of lines says about `entity`'s missing `actions`, the first number deciding, then the next. */
function score(lines: readonly GrantLine[], entity: AccessEntity, actions: readonly string[]): [elsewhere: number, here: number, all: number] {
	const elsewhere = new Set<string>();
	const here = new Set<string>();
	for (const line of lines) {
		if ('entity' in line && line.entity === entity.name) line.actions.forEach((a) => here.add(a));
		else line.actions.filter((a) => actions.includes(a)).forEach((a) => elsewhere.add(a));
		if ('context' in line && line.context === entity.context) line.actions.filter((a) => entity.actions.includes(a)).forEach((a) => here.add(a));
	}
	return [elsewhere.size, here.size, new Set(lines.flatMap((l) => l.actions)).size];
}

/** Whether `a` beats `b`: the first number they differ in decides. A tie is the first in the file's. */
function beats(a: readonly number[], b: readonly number[]): boolean {
	const at = a.findIndex((n, i) => n !== b[i]);
	return at !== -1 && a[at]! > b[at]!;
}

/** Somebody changes things with this list: it adds or changes something. One that only removes is an extra right. */
const works = ({ lines }: GrantList): boolean => lines.some((l) => l.actions.includes('create') || l.actions.includes('update'));

const rolesOf = ({ gains }: GrantList): string[] => [...new Set(gains.map((t) => t.role))];

/** `lists`, but for those that don't hold, unless none does. */
const preferring = <T>(lists: T[], holds: (list: T) => boolean): T[] => (lists.some(holds) ? lists.filter(holds) : lists);

/**
 * The path of the list `entity`'s missing `actions` belong in. No path when nothing says which: no role is granted
 * anything, or no default role is named and the lists belong to different roles.
 *
 * `gainsAt`: the table's difference with the entity's line in that list. `missing`: every permission the message names.
 */
export function grantPlaceFor(
	access: AccessConfig,
	entity: AccessEntity,
	actions: readonly string[],
	missing: ReadonlySet<string>,
	gainsAt: (path: string[]) => Gains,
): GrantPlace {
	const named: Omit<GrantList, 'gains'>[] = [
		...Object.entries(access.grant_sets).map(([name, set]) => ({ path: ['access', 'grant_sets', name, 'grants'], lines: set.grants })),
		...Object.entries(access.roles).map(([name, role]) => ({
			path: ['access', 'roles', name, 'grants'],
			lines: role.grants.filter((g): g is GrantLine => typeof g !== 'string'),
		})),
	];
	const inUse = named.filter((l) => l.lines.length > 0).map((l) => ({ ...l, gains: gainsAt(l.path) })).filter((l) => l.gains.length > 0);
	// What only the app itself has says nothing about people.
	const people = preferring(inUse, (l) => rolesOf(l).some((role) => role !== SYSTEM_ROLE));

	if (access.default_role === undefined && new Set(people.map((l) => rolesOf(l).join())).size > 1) {
		return { path: null, between: people.map((l) => ({ path: l.path, roles: rolesOf(l) })) };
	}
	const reachesTheDefault = (l: GrantList) => access.default_role !== undefined && rolesOf(l).includes(access.default_role);
	const known = people.some((l) => works(l) && !reachesTheDefault(l)) ? people.filter((l) => !reachesTheDefault(l)) : people;
	const fit = preferring(known, (l) => l.gains.every((t) => missing.has(t.permission)));

	let best: { path: string[]; score: number[] } | null = null;
	for (const { path, lines } of fit) {
		const s = score(lines, entity, actions);
		if (best === null || beats(s, best.score)) best = { path, score: s };
	}
	return best === null ? { path: null, between: [] } : { path: best.path };
}
