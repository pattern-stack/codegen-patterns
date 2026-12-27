/**
 * The access message against configs nobody thought of (ACCESS-2c-1): sets and lines shared by an anchor, includes, sets
 * no role uses, contexts, bases over one kind or two, parts and logs, `nobody`, no default role, a misspelled name, lists
 * written every way, comments and both line endings. Each is generated from its number, so a failure names the one to run.
 *
 * What the message says is read from its words, what happens from the table of the project with the lines pasted. Where the
 * message names no list, the lines go into each list of the config in turn.
 */
import { describe, expect, it } from 'bun:test';
import yaml from 'yaml';

import { addToAccessList, applyAccessEdits } from '../../cli/shared/access-edit';
import type { AccessAddition, ProjectAccess } from '../../derived/access';
import { ENTITY, WHOEVER, comments, derive, difference, paste, said } from './_access-fix';

const CONFIGS = 160;

type Line = { entity: string; actions: string[] } | { context: string; actions: string[] };
interface GrantSet {
	about: string;
	grants: Line[];
}
interface Role {
	about: string;
	includes?: string[];
	grants?: (string | Line)[];
}
interface Config {
	access: { default_role?: string; grant_sets: Record<string, GrantSet>; roles: Record<string, Role>; nobody?: string[] };
}

/** Numbers between 0 and 1, the same ones for the same seed (mulberry32). */
function numbers(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const ALL = ['read', 'create', 'update', 'delete'];
const READ_ONLY = 'generate: { writes: false }\n';

/** A project from its number: the config's text and the entities' files. */
function project(seed: number): { text: string; entities: Record<string, string> } {
	const next = numbers(seed * 7919);
	const chance = (p: number) => next() < p;
	const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
	const some = <T>(from: readonly T[], p: number): T[] => from.filter(() => chance(p));

	const entities: Record<string, string> = {};
	const actionsOf: Record<string, string[]> = {};
	const add = (name: string, text: string, actions: string[]) => {
		entities[name] = text;
		actionsOf[name] = actions;
	};
	const inWork = (name: string, text: string) => text.replace(`plural: ${name}s\n`, `plural: ${name}s\n  context: work\n`);
	for (const name of ['comment', 'invoice', 'salary', 'post']) {
		if (name !== 'invoice' && chance(0.35)) continue;
		const readOnly = name !== 'invoice' && chance(0.25);
		const merges = chance(0.25);
		const text = ENTITY(name, `${readOnly ? READ_ONLY : ''}${merges ? 'permissions: [merge]\n' : ''}`);
		add(name, chance(0.3) ? inWork(name, text) : text, [...(readOnly ? ['read'] : ALL), ...(merges ? ['merge'] : [])]);
	}
	if (chance(0.6)) {
		const writes = chance(0.3) ? READ_ONLY : '';
		const kinds = chance(0.5) ? ['image', 'clip'] : ['image'];
		// With a kind that has no table of its own, the base has a create.
		const open = chance(0.6);
		const apart = chance(0.2) ? 'access: { grant_children_automatically: false }\n' : '';
		const choices = [...kinds, ...(open ? ['upload'] : [])].join(', ');
		add(
			'asset',
			`entity: { name: asset, plural: assets }\ndiscriminator: kind\n${apart}${writes}fields:\n  kind: { type: enum, choices: [${choices}], required: true }\n`,
			writes ? ['read'] : open ? ALL : ['read', 'update', 'delete'],
		);
		for (const kind of kinds) {
			const publishes = chance(0.3);
			add(
				kind,
				`entity: { name: ${kind}, plural: ${kind}s }\ninherits: asset\n${writes}${publishes ? 'permissions: [publish]\n' : ''}fields:\n  caption: { type: string, required: true }\n`,
				[...(writes ? ['read'] : ALL), ...(publishes ? ['publish'] : [])],
			);
		}
	}
	if (chance(0.35)) {
		const log = chance(0.4);
		const own = log ? 'read' : 'delete';
		const text = ENTITY(
			'invoice_note',
			`${log ? 'insert_only: true\n' : ''}permissions: [${own}]\nrelationships: { invoice: { type: part_of, target: invoice, foreign_key: invoice_id, inverse: notes } }\n`,
		);
		add('invoice_note', entities.invoice!.includes('context: work') ? inWork('invoice_note', text) : text, [own]);
	}

	const names = Object.keys(entities);
	const usesContext = chance(0.4) && names.some((n) => entities[n]!.includes('context: work'));
	// The base is the new one often: that is where a line gives more than it says.
	const known = some(names, 0.55).filter((n) => n !== 'asset' || chance(0.3));
	if (known.length === 0) known.push(names[0]!);
	const line = (): Line => {
		if (usesContext && chance(0.25)) return { context: 'work', actions: [...new Set(['read', ...some(ALL, 0.7)])] };
		const entity = pick(known);
		const actions = chance(0.5) ? actionsOf[entity]! : some(actionsOf[entity]!, 0.5);
		return { entity, actions: actions.length > 0 ? actions : [actionsOf[entity]![0]!] };
	};
	const lines = () => Array.from({ length: 1 + Math.floor(next() * 3) }, line);

	// The same object twice is printed as an anchor and its alias.
	const sets: Record<string, GrantSet> = {};
	const shared: Line[][] = [];
	const setNames = some(['browse', 'do_the_work', 'manage', 'sweep'], 0.7);
	if (setNames.length === 0) setNames.push('browse');
	for (const name of setNames) {
		if (shared.length > 0 && chance(0.08)) sets[name] = pick(Object.values(sets));
		else {
			const reuse = shared.length > 0 && chance(0.2);
			const grants = reuse ? pick(shared) : lines();
			if (!reuse) shared.push(grants);
			sets[name] = { about: 'A set.', grants };
		}
	}
	const roleNames = ['guest', ...some(['member', 'admin', 'partner', 'system'], 0.65)];
	if (chance(0.3)) roleNames.reverse();
	const roles: Record<string, Role> = {};
	for (const [i, name] of roleNames.entries()) {
		const includes = some(roleNames.slice(0, i), 0.25);
		const used = some(setNames, 0.35);
		const grants = chance(0.2) ? [...used, ...lines()] : chance(0.1) ? pick(shared) : used;
		roles[name] = { about: 'A role.', ...(includes.length > 0 ? { includes } : {}), grants };
	}
	if (chance(0.07)) pick(Object.values(roles)).grants = ['brwose'];
	const defaultRole = chance(0.07) ? 'gest' : chance(0.7) ? 'guest' : pick(roleNames.filter((n) => n !== 'system'));
	const nobody: string[] = [];
	if (chance(0.35)) {
		// A kind more often than not: a new base's line then meets it.
		const kept = entities.image && chance(0.7) ? 'image' : pick(names);
		// Not one a line grants as well: the config then contradicts itself before anything is missing.
		const granted = JSON.stringify([sets, roles]);
		if (![kept, 'asset', 'work'].some((n) => granted.includes(`"${n}"`))) nobody.push(...some(actionsOf[kept]!, 0.7).map((a) => `${kept}.${a}`));
	}
	const access: Config['access'] = {
		...(chance(0.75) ? { default_role: defaultRole } : {}),
		// The sets are the last thing in the file now and then.
		...(chance(0.7) ? { grant_sets: sets, roles } : { roles, grant_sets: sets }),
		...(nobody.length > 0 ? { nobody } : {}),
	};
	const contexts = usesContext ? { contexts: { work: { grant_children_automatically: true } } } : {};
	const config = { runtime: 'package', ...(chance(0.5) ? { access, ...contexts } : { ...contexts, access }) };

	const doc = new yaml.Document(config, { aliasDuplicateObjects: true });
	let notes = 0;
	yaml.visit(doc, {
		Seq(_key, node) {
			node.flow = node.items.length === 0 || chance(node.items.every((i) => yaml.isScalar(i)) ? 0.7 : 0.15);
			const last = node.items.at(-1);
			if (!node.flow && yaml.isNode(last) && chance(0.3)) last.comment = ` note ${notes++}`;
			if (node.items.length > 0 && chance(0.15)) node.commentBefore = ` above ${notes++}`;
		},
		Map(_key, node) {
			if (node.has('actions')) node.flow = chance(0.8);
			else if (node.has('about')) node.flow = chance(0.2);
		},
	});
	let text = doc.toString({ indent: pick([2, 2, 4]), lineWidth: chance(0.1) ? 60 : 0, indentSeq: chance(0.8) });
	if (chance(0.2)) text = text.replaceAll('\n', '\r\n');
	if (chance(0.25)) text = text.trimEnd();
	return { text, entities };
}

/** Every list of lines in the config, by its path. */
function listsOf(config: Config): string[][] {
	const holds = (grants: readonly unknown[] | undefined) => grants?.some((g) => typeof g !== 'string');
	return [
		...Object.entries(config.access.grant_sets).filter(([, s]) => holds(s.grants)).map(([name]) => ['access', 'grant_sets', name, 'grants']),
		...Object.entries(config.access.roles).filter(([, r]) => holds(r.grants)).map(([name]) => ['access', 'roles', name, 'grants']),
	];
}

/** Lines that have a place and no line number (an alias, a parent on one line), put there as a person would. */
function byHand(text: string, additions: readonly AccessAddition[]): string {
	if (additions.length === 0) return text;
	const config = yaml.parse(text) as Config;
	for (const { under, items } of additions) (under.split('.').reduce((at, key) => (at as Record<string, unknown>)[key], config as unknown) as unknown[]).push(...items.map((i) => yaml.parse(i) as unknown));
	return yaml.stringify(config);
}

const NEXT_STOP = /^access\.nobody lists (.*?), so generation stops there next/gm;
/** What the message says the next run stops on. */
const saidToStop = (text: string) => [...new Set([...text.matchAll(NEXT_STOP)].flatMap(([, permissions]) => permissions!.split(', ')))].sort();
/** What it stops on. */
const stops = (access: ProjectAccess) =>
	access.issues.filter((i) => i.rule !== 'unused').map((i) => /^lists (\S+) as granted to nobody, but/.exec(i.message)?.[1] ?? `${i.at}: ${i.message}`).sort();

/** What came up, so a generator that stops making a case is noticed. */
const met = { pasted: 0, tried: 0, noDefault: 0, misspelled: 0, besides: 0, covered: 0, keptBack: 0, openWindows: 0 };

describe('what the message says is what happens', () => {
	it.each(Array.from({ length: CONFIGS }, (_, i) => i + 1))('config %d', async (seed) => {
		const { text, entities } = project(seed);
		const before = await derive(text, entities);
		if (before.fix === undefined) return;
		const { fix } = before;
		const claims = said(fix.text, before);
		if (/^They cover/m.test(fix.text)) met.covered++;
		if (/then also has/.test(fix.text)) met.besides++;
		if (saidToStop(fix.text).length > 0) met.keptBack++;
		if (text.includes('\r\n') && !text.endsWith('\n')) met.openWindows++;

		// A name in `access:` that resolves to nothing: that first, and no list is named.
		const wrong = before.issues.filter((i) => i.rule === 'reference').map((i) => i.at);
		if (wrong.length > 0) {
			met.misspelled++;
			for (const at of wrong) expect(fix.text.split('\n')[0]).toContain(at);
			expect(Object.keys(claims)).toEqual([WHOEVER]);
		}

		if (claims[WHOEVER] === undefined) {
			met.pasted++;
			const pasted = byHand(paste(text, fix.text, 'grant'), fix.grant.filter((a) => a.edit === null));
			const after = await derive(pasted, entities);
			expect(claims).toEqual(difference(before, after));
			expect(stops(after)).toEqual(saidToStop(fix.text));
			if (fix.grant.every((a) => a.edit !== null)) {
				expect(applyAccessEdits(text, fix.grant.map((a) => a.edit!))).toBe(pasted);
				expect(comments(pasted)).toEqual(expect.arrayContaining(comments(text)));
			}
			return;
		}

		if (wrong.length === 0) met.noDefault++;
		const { items } = fix.grant.find((a) => a.under === 'the grants of a role')!;
		for (const path of listsOf(yaml.parse(text) as Config)) {
			const edit = addToAccessList(text, path, [{ items }]);
			if (edit === null) continue; // an alias, or a parent on one line: no line can go there
			met.tried++;
			const after = await derive(applyAccessEdits(text, [edit]), entities);
			for (const [role, gained] of Object.entries(difference(before, after))) {
				const had = before.table.roles.find((r) => r.name === role)!.permissions;
				expect([path.join('.'), role, gained]).toEqual([path.join('.'), role, claims[WHOEVER].filter((p) => !had.includes(p))]);
			}
			const known = new Set(before.issues.map((i) => i.message));
			const reached = Object.keys(difference(before, after)).length > 0;
			if (reached) expect(stops({ ...after, issues: after.issues.filter((i) => !known.has(i.message)) })).toEqual(saidToStop(fix.text));
		}
	});

	it('and the configs had every case', () => {
		if (process.env.SHOW_MET) console.log(met);
		for (const [name, times] of Object.entries(met)) expect([name, times >= 5]).toEqual([name, true]);
	});
});
