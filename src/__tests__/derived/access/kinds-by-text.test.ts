/**
 * ACCESS-2c-2: a base is no way round its kinds, read from the services as they are printed. `kinds-asked.test.ts` holds the
 * same over the derivation; this one asks nothing of `requirementsFor`, so a mistake there, or a line a template drops,
 * can't be on both sides. What a method asks for is taken from its text, and what a role can hold from the resolved table.
 *
 * A family has two kinds here, so a line that names the wrong one shows. The role is the worst there is: for each permission
 * the kind's own service asks for, somebody who holds every grant but the ones that give it.
 */
import { describe, expect, it } from 'bun:test';

import { resolveAccessTable, type AccessEntity } from '../../../derived/access';
import { AccessConfigSchema, ContextsConfigSchema } from '../../../schema/codegen-config.schema';
import type { DefinitionSet } from '../_inputs';
import { renderEntities } from '../_render';
import { accessOf, entity, type Doc } from './_access';

const ACTIONS = ['read', 'create', 'update', 'delete'];
/** What a memo is a part of: nothing, an album, or the folder its base may be a part of. */
type PartOf = 'nothing' | 'album' | 'folder';
interface Shape {
	passesOn: boolean;
	baseContext: 'work' | undefined;
	memoContext: 'work' | 'hr' | undefined;
	basePart: boolean;
	memoPart: PartOf;
	/** Which of the two keeps `delete` for itself. */
	keeps: 'nobody' | 'document' | 'memo';
}

const SHAPES: Shape[] = [true, false].flatMap((passesOn) =>
	([undefined, 'work'] as const).flatMap((baseContext) =>
		([undefined, 'work', 'hr'] as const).flatMap((memoContext) =>
			[false, true].flatMap((basePart) =>
				(['nothing', 'album', 'folder'] as const).flatMap((memoPart) =>
					(['nobody', 'document', 'memo'] as const).map((keeps) => ({ passesOn, baseContext, memoContext, basePart, memoPart, keeps })),
				),
			),
		),
	),
).filter(
	(s) =>
		(s.memoPart !== 'folder' || s.basePart) &&
		// Only a part may keep a built-in action, or a kind that follows a part.
		(s.keeps !== 'document' || s.basePart) &&
		(s.keeps !== 'memo' || s.memoPart !== 'nothing' || (s.basePart && s.passesOn)),
);

const partOf = (owner: string, inverse: string, key = `${owner}_id`): Doc => ({ relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: key, inverse } } });
const inContext = (context: string | undefined) => (context === undefined ? {} : { context });

function familyOf(s: Shape): Doc[] {
	const kept = (name: Shape['keeps']) => (s.keeps === name ? { permissions: ['delete'] } : {});
	return [
		entity(
			'document',
			{
				discriminator: 'kind',
				fields: { kind: { type: 'enum', choices: ['memo', 'pic', 'upload'], required: true }, name: { type: 'string', required: true } },
				...(s.passesOn ? {} : { access: { grant_children_automatically: false } }),
				...(s.basePart ? partOf('folder', 'documents') : {}),
				...kept('document'),
			},
			inContext(s.baseContext),
		),
		entity(
			'memo',
			{
				inherits: 'document',
				fields: { body: { type: 'string', required: true } },
				...(s.memoPart === 'album' ? partOf('album', 'memos') : s.memoPart === 'folder' ? partOf('folder', 'memos', 'filed_in_id') : {}),
				...kept('memo'),
			},
			inContext(s.memoContext),
		),
		entity('photo', { inherits: { base: 'document', as: 'pic' }, fields: { width: { type: 'integer', required: true } } }, inContext('work')),
		...(s.basePart ? [entity('folder', {}, inContext(s.baseContext))] : []),
		...(s.memoPart === 'album' ? [entity('album', {}, inContext(s.memoContext))] : []),
	];
}

/** What a printed method asks for: always, and for a row whose kind is `kind`. */
function asks(service: string, method: string): { always: string[]; ofKind: (kind: string) => string[] } {
	const text = new RegExp(`\\n  (?:override )?async ${method}\\b[\\s\\S]*?\\n  \\}\\n`).exec(service)?.[0];
	if (text === undefined) throw new Error(`the service has no ${method}`);
	const always = [...text.matchAll(/this\.access\.require\('([^']+)'\)/g)].map((m) => m[1]!);
	const byKind = /requireForKind\w*\([^\n]*?(\{ .*\})/.exec(text)?.[1] ?? '';
	return { always, ofKind: (kind) => [...(new RegExp(`\\b${kind}: \\[([^\\]]*)\\]`).exec(byKind)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!) };
}

/** The base's operation on a kind's row, and the kind's own. */
const SAME = [['findAllKinds', 'get'], ['findKindById', 'get'], ['listKind', 'get'], ['countKind', 'get'], ['update', 'update'], ['delete', 'delete']] as const;

function waysRound(s: Shape): string[] {
	const entities = familyOf(s);
	const used = [...new Set(entities.flatMap((e) => (e.entity as { context?: string }).context ?? []))];
	const contexts = Object.fromEntries(used.map((name) => [name, { grant_children_automatically: true }]));
	const { catalog } = accessOf(entities, { contexts });
	const service = (name: string) => [...renderEntities({ entities, junctions: [] } as unknown as DefinitionSet, [name], {}, ['service.ejs.t']).values()][0]!;
	const [base, memo, photo] = [service('document'), service('memo'), service('photo')];

	/** The permissions each single line of a block gives. A role's are its lines' together. */
	const lines = [
		...catalog.entities.flatMap((e: AccessEntity) => e.actions.filter((a) => ACTIONS.includes(a)).map((action) => ({ entity: e.name, actions: [action] }))),
		...used.flatMap((context) => ACTIONS.map((action) => ({ context, actions: [action] }))),
	].map((line) => {
		const config = AccessConfigSchema.parse({ roles: { clerk: { about: 'c', grants: [line] } } });
		return resolveAccessTable({ catalog, access: config, contexts: ContextsConfigSchema.parse(contexts) }).table.ticks.map((t) => t.permission);
	});
	/** Everything somebody can hold who doesn't hold `permission`. */
	const allBut = (permission: string) => new Set(lines.filter((given) => !given.includes(permission)).flat());
	const done = (needs: readonly string[], held: ReadonlySet<string>) => needs.length > 0 && needs.every((p) => held.has(p));

	return ([['memo', 'memo', memo], ['photo', 'pic', photo]] as const).flatMap(([kind, value, own]) =>
		SAME.flatMap(([ofBase, ofKind]) => {
			const [through, itself] = [asks(base, ofBase), asks(own, ofKind).always];
			const said = `${JSON.stringify(s)}: ${kind}`;
			if (through.always.length === 0 || itself.length === 0) return [`${said}, ${ofBase} or ${ofKind} asks nothing`];
			const needs = [...through.always, ...through.ofKind(value)];
			const round = itself.filter((p) => done(needs, allBut(p))).map((p) => `${said}, ${ofBase} asks ${needs.join(', ')}, and is a way round ${p}`);
			// The other way: a kind's own service asks what the base's asks of its owner. One that keeps the action for itself doesn't.
			const keeps = ofKind === 'delete' && s.keeps === kind;
			const back = s.basePart && !keeps ? through.always.filter((p) => done(itself, allBut(p))).map((p) => `${said}, ${ofKind} asks ${itself.join(', ')}, and is a way round ${p}`) : [];
			return [...round, ...back];
		}),
	);
}

describe('a base is no way round its kinds, by the printed services', () => {
	it('is tried on every shape of a family', () => {
		expect(SHAPES.length).toBeGreaterThan(100);
	});

	for (const passesOn of [true, false]) {
		for (const basePart of [true, false]) {
			it(`${passesOn ? 'passes its grants on' : 'keeps them apart'}, ${basePart ? 'and is a part' : 'and is no part'}`, () => {
				expect(SHAPES.filter((s) => s.passesOn === passesOn && s.basePart === basePart).flatMap(waysRound)).toEqual([]);
			});
		}
	}
});
