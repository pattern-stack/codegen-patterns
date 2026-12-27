/**
 * ACCESS-2c-2: a base is no way round its kinds. An operation of `document` can read, change or delete a `memo`, so whoever may
 * not do that to a memo may not do it through its base, however their role came by what the base asks.
 *
 * Both sides are derived, over every shape of a family crossed with every way to grant: what the resolved table gives a role,
 * against what each operation asks. No condition of `kindsAskedFor` is written here, so one it is missing shows up. From the
 * reader's own sweep, which found the four there are.
 */
import { describe, expect, it } from 'bun:test';

import { resolveAccessTable, type ProjectAccess } from '../../../derived/access';
import { kindsAskedFor } from '../../../derived/access/requirements';
import { AccessConfigSchema, ContextsConfigSchema } from '../../../schema/codegen-config.schema';
import { accessOf, entity, type Doc } from './_access';

const ACTIONS = ['read', 'create', 'update', 'delete'];

/** Every combination, one key from each list. */
function every<T extends Record<string, readonly unknown[]>>(axes: T): { [K in keyof T]: T[K][number] }[] {
	return Object.entries(axes).reduce<Record<string, unknown>[]>((all, [key, values]) => all.flatMap((c) => values.map((v) => ({ ...c, [key]: v }))), [{}]) as never;
}
const partOf = (owner: string, inverse: string): Doc => ({ relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse } } });
const inContext = (context: string | undefined) => (context === undefined ? {} : { context });

const SHAPES = every({
	passesOn: [true, false],
	baseContext: [undefined, 'work'],
	kindContext: [undefined, 'work', 'hr'],
	basePart: [false, true],
	kindPart: [false, true],
	/** A part may keep an action for itself. */
	baseOwn: [false, true],
	kindOwn: [false, true],
}).filter((s) => (!s.baseOwn || s.basePart) && (!s.kindOwn || s.kindPart || (s.basePart && s.passesOn)));
type Shape = (typeof SHAPES)[number];

function familyOf(s: Shape): Doc[] {
	return [
		entity(
			'document',
			{
				discriminator: 'kind',
				fields: { kind: { type: 'enum', choices: ['memo', 'upload'], required: true }, name: { type: 'string', required: true } },
				...(s.passesOn ? {} : { access: { grant_children_automatically: false } }),
				...(s.basePart ? partOf('folder', 'documents') : {}),
				...(s.baseOwn ? { permissions: ['delete'] } : {}),
			},
			inContext(s.baseContext),
		),
		entity('memo', { inherits: 'document', fields: { body: { type: 'string', required: true } }, ...(s.kindPart ? partOf('album', 'memos') : {}), ...(s.kindOwn ? { permissions: ['delete'] } : {}) }, inContext(s.kindContext)),
		...(s.basePart ? [entity('folder', {}, inContext(s.baseContext))] : []),
		...(s.kindPart ? [entity('album', {}, inContext(s.kindContext))] : []),
	];
}

/** Each way a role comes by a permission: a line naming one of the entities or the base's context, itself or through a set or another role. */
function grantsOf(entities: Doc[], access: ProjectAccess): { how: string; config: object }[] {
	const lines: { how: string; line: object }[] = entities.flatMap(({ entity: { name } }: Doc & { entity: { name: string } }) => {
		const actions = access.catalog.entities.find((e) => e.name === name)!.actions.filter((a) => ACTIONS.includes(a));
		return [actions, ...actions.map((a) => [a])].filter((list) => list.length > 0).map((list) => ({ how: `${name} [${list}]`, line: { entity: name, actions: list } }));
	});
	for (const context of new Set(access.catalog.entities.flatMap((e) => e.context ?? []))) {
		lines.push({ how: `context ${context}`, line: { context, actions: ACTIONS } });
	}
	return lines.flatMap(({ how, line }) => [
		{ how, config: { roles: { clerk: { about: 'c', grants: [line] } } } },
		{ how: `${how}, by a set of an included role`, config: { grant_sets: { set: { about: 's', grants: [line] } }, roles: { low: { about: 'l', grants: ['set'] }, clerk: { about: 'c', includes: ['low'], grants: [] } } } },
	]);
}

const CONTEXTS = { work: { grant_children_automatically: true }, hr: { grant_children_automatically: true } };
/** The base's operations that reach a kind's row, and the kind's own that does the same. */
const SAME = [['findAllKinds', 'get'], ['findKindById', 'get'], ['listKind', 'get'], ['countKind', 'get'], ['update', 'update'], ['delete', 'delete']] as const;

function waysRound(shape: Shape): string[] {
	const entities = familyOf(shape);
	const used = new Set(entities.flatMap((e) => (e.entity as { context?: string }).context ?? []));
	const contexts = Object.fromEntries(Object.entries(CONTEXTS).filter(([name]) => used.has(name)));
	const plain = accessOf(entities, { contexts });
	const asks = (name: string, method: string) => plain.catalog.requirements.find((r) => r.entity === name && r.layer === 'service' && r.name === method)!.requires;
	return grantsOf(entities, plain).flatMap(({ how, config }) => {
		// Only the table depends on the grant, so the catalog is derived once for each shape.
		const { table } = resolveAccessTable({ catalog: plain.catalog, access: AccessConfigSchema.parse(config), contexts: ContextsConfigSchema.parse(contexts) });
		const held = new Set(table.ticks.filter((t) => t.role === 'clerk').map((t) => t.permission));
		const holds = (requires: { permission: string }[]) => requires.every((r) => held.has(r.permission));
		return SAME.flatMap(([ofBase, ofKind]) => {
			const base = asks('document', ofBase);
			const own = asks('memo', ofKind);
			const said = `${JSON.stringify(shape)}, granted ${how}: ${ofBase}`;
			// Through the base, what it asks on a memo's row: everything but another kind's.
			const through = holds(base) && !holds(own) ? [`${said} does what memo.${ofKind} refuses`] : [];
			// And back: a memo is a row of what its base is a part of, so its own service asks for that too, unless it keeps the action.
			const keeps = shape.kindOwn && ofKind === 'delete';
			const back = shape.basePart && !keeps && holds(own) && !holds(base.filter((r) => r.onRowKind === undefined)) ? [`${said} asks its owner, and memo.${ofKind} doesn't`] : [];
			return [...through, ...back];
		});
	});
}

describe('a base is no way round its kinds, nor a kind round its base', () => {
	it('has every shape of a family, and none is refused by the rules', () => {
		expect(SHAPES.length).toBeGreaterThan(80);
		expect(SHAPES.some((s) => s.basePart && s.kindPart)).toBe(true);
	});

	for (const passesOn of [true, false]) {
		for (const basePart of [true, false]) {
			it(`${passesOn ? 'passes its grants on' : 'keeps them apart'}, ${basePart ? 'and is a part' : 'and is no part'}`, () => {
				expect(SHAPES.filter((s) => s.passesOn === passesOn && s.basePart === basePart).flatMap(waysRound)).toEqual([]);
			});
		}
	}
});

describe('which kinds a base asks about', () => {
	const shape = (over: Partial<Shape>): Shape => ({ passesOn: true, baseContext: undefined, kindContext: undefined, basePart: false, kindPart: false, baseOwn: false, kindOwn: false, ...over });
	const asked = (over: Partial<Shape>) => {
		const set = familyOf(shape(over)) as never[];
		return kindsAskedFor(set[0]!, set).map((k) => k.name);
	};

	it('none when a grant that names the base is the only one that reaches it; the kind, in each of the four cases it may not', () => {
		expect(asked({})).toEqual([]);
		expect(asked({ baseContext: 'work', kindContext: 'work' })).toEqual([]);
		expect(asked({ kindContext: 'hr' })).toEqual([]);
		expect(asked({ passesOn: false })).toEqual(['memo']);
		expect(asked({ baseContext: 'work', kindContext: 'hr' })).toEqual(['memo']);
		expect(asked({ baseContext: 'work' })).toEqual(['memo']);
		expect(asked({ kindPart: true })).toEqual(['memo']);
		expect(asked({ basePart: true })).toEqual(['memo']);
	});

	it('a kind of a base that is a part has no permission of its own: it asks what the base asks, so nothing is asked twice', () => {
		const { catalog } = accessOf(familyOf(shape({ basePart: true })));
		const of = (name: string, method: string) => catalog.requirements.find((r) => r.entity === name && r.layer === 'service' && r.name === method)!.requires;
		expect(catalog.permissions.filter((p) => p.entity === 'memo' || p.entity === 'document')).toEqual([]);
		expect(of('memo', 'get')).toEqual([{ permission: 'folder.read', through: ['memo', 'document', 'folder'] }]);
		expect(of('memo', 'create')).toEqual([{ permission: 'folder.update', through: ['memo', 'document', 'folder'] }]);
		expect(of('document', 'delete')).toEqual([{ permission: 'folder.update', through: ['document', 'folder'] }]);
	});

	it('a grant that names such a kind is refused, and says what to grant instead', () => {
		const access = accessOf(familyOf(shape({ basePart: true })), { access: { roles: { clerk: { about: 'c', grants: [{ entity: 'memo', actions: ['delete'] }] } } } });
		const said = access.issues.find((i) => i.rule === 'reference')!.message;
		expect(said).toContain("memo is a document, which is a part, and its operations check its owner's permissions: grant folder.update.");
	});

	it('told apart, it has its own, asked beside the owner’s, on its own service and through the base', () => {
		const { catalog } = accessOf(familyOf(shape({ basePart: true, passesOn: false })));
		const of = (name: string, method: string) => catalog.requirements.find((r) => r.entity === name && r.layer === 'service' && r.name === method)!.requires.map((r) => r.permission);
		expect(of('memo', 'delete')).toEqual(['folder.update', 'memo.delete']);
		expect(of('document', 'delete')).toEqual(['folder.update', 'memo.delete']);
		expect(catalog.entities.find((e) => e.name === 'memo')!.asks!['read']).toEqual(['folder.read', 'memo.read']);
	});

	it('a part of something else, on a base that is a part, asks both owners', () => {
		const { catalog } = accessOf(familyOf(shape({ basePart: true, kindPart: true })));
		expect(catalog.requirements.find((r) => r.entity === 'memo' && r.layer === 'service' && r.name === 'update')!.requires.map((r) => r.permission)).toEqual(['album.update', 'folder.update']);
	});
});
