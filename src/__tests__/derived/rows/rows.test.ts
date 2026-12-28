/**
 * `deriveProjectRows` (SYNC-3 step 2): what a row, a link's row and each shape look like, and which of their paths are
 * dates. The fixture sets are read as the CLI reads them; the rest are written here.
 */

import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'yaml';

import { datePaths, deriveProjectRows, type ProjectRows, type RowField, type ShapeNode } from '../../../derived/rows';
import { entityClassName } from '../../../derived/api/names';
import { loadRelationsEmitContext } from '../../../emitters/relations/load-context';
import { kebab } from '../../../config/file-naming';
import { renderAllBackendFiles } from '../_render';
import { evaluate } from '../_evaluate';
import { parsedSet, REPO_ROOT, type DefinitionSet } from '../_inputs';

type Doc = Record<string, unknown>;

function rowsAt(cwd: string, entitiesDir: string, junctionsDir: string, behaviorsTimezone = true): ProjectRows {
	const { ctx } = loadRelationsEmitContext(cwd, {}, { entitiesDir, junctionsDir });
	return deriveProjectRows({ ...ctx, behaviorsTimezone });
}

/** A set written here, through the same loader. */
function rowsOf(entities: Doc[], behaviorsTimezone = true, junctions: Doc[] = []): ProjectRows {
	const dir = mkdtempSync(join(tmpdir(), 'rows-set-'));
	try {
		for (const folder of ['entities', 'junctions']) mkdirSync(join(dir, folder));
		for (const doc of entities) writeFileSync(join(dir, 'entities', `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));
		for (const [i, doc] of junctions.entries()) writeFileSync(join(dir, 'junctions', `${i}.yaml`), yaml.stringify(doc));
		return rowsAt(dir, join(dir, 'entities'), join(dir, 'junctions'), behaviorsTimezone);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const entity = (name: string, fields: Doc, extra: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, fields, ...extra });
const of = (rows: ProjectRows, name: string) => rows.entities.get(name)!;
const field = (fields: readonly RowField<string>[], prop: string) => fields.find((f) => f.prop === prop)!;
const props = (node: ShapeNode) => node.fields.map((f) => f.prop);
const paths = (node: ShapeNode) => datePaths(node).map((p) => `${p.path.join('.')}:${p.date}`);

describe('a row’s fields', () => {
	const account = entity('account', { name: { type: 'string', required: true } });
	const task = entity(
		'task',
		{
			title: { type: 'string', required: true },
			due_on: { type: 'date' },
			seen_at: { type: 'datetime' },
			local_at: { type: 'datetime', timezone: false },
			fee: { type: 'decimal' },
			tags: { type: 'string_array' },
			extra: { type: 'json' },
			state: { type: 'enum', choices: ['open', 'done'], required: true },
			account_id: { type: 'uuid' },
		},
		{
			relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
			behaviors: ['timestamps', 'external_id_tracking'],
			tenant_scoped: true,
		},
	);
	const note = entity('note', { kind: { type: 'enum', choices_of: 'task.state' } });
	const rows = rowsOf([account, task, note]);
	const table = of(rows, 'task').table;

	it('are the columns that leave the server: no tenant column codegen adds, no provider', () => {
		expect(table.map((f) => f.prop)).toEqual([
			'id', 'accountId', 'title', 'dueOn', 'seenAt', 'localAt', 'fee', 'tags', 'extra', 'state', 'externalId', 'createdAt', 'updatedAt',
		]);
	});

	it('say which kind of moment each moment is, and that nothing else is one, a day included', () => {
		expect(field(table, 'dueOn')).toMatchObject({ kind: 'date', date: null });
		expect(Object.fromEntries(table.flatMap((f) => (f.date ? [[f.prop, f.date]] : [])))).toEqual({
			seenAt: 'timestamptz',
			localAt: 'timestamp',
			createdAt: 'timestamptz',
			updatedAt: 'timestamptz',
		});
		const behaviorsOff = of(rowsOf([account, task], false), 'task').table;
		expect(field(behaviorsOff, 'createdAt').date).toBe('timestamp');
		// A declared field's zone is its own `timezone:`, not the project's.
		expect(field(behaviorsOff, 'seenAt').date).toBe('timestamptz');
	});

	it('keep a decimal as the text the database gives, a list as a list, JSON as JSON', () => {
		expect(field(table, 'fee')).toMatchObject({ kind: 'decimal', date: null, nullable: true });
		expect(field(table, 'tags')).toMatchObject({ kind: 'string', isArray: true });
		expect(field(table, 'extra')).toMatchObject({ kind: 'json', date: null });
	});

	it('name an enum’s choices, and the owner’s enum with choices_of', () => {
		expect(field(table, 'state')).toMatchObject({ choices: ['open', 'done'], choicesOf: null });
		expect(field(of(rows, 'note').table, 'kind')).toMatchObject({ choices: ['open', 'done'], choicesOf: 'task.state' });
	});

	it('say where each comes from', () => {
		expect(['id', 'accountId', 'title', 'createdAt', 'externalId'].map((p) => field(table, p).from)).toEqual([
			'task.id',
			'task.relationships.account',
			'task.fields.title',
			'task.behaviors.timestamps',
			'task.behaviors.external_id_tracking',
		]);
	});
});

describe('a link’s fields', () => {
	const rows = rowsOf([entity('player', { name: { type: 'string' } }), entity('team', { name: { type: 'string' } })], false, [
		{ pattern: 'Junction', between: ['player', 'team'], fields: { joined_on: { type: 'date', required: true } } },
	]);
	const link = rows.links.get('player_team')!.table;

	it('are every column of its table, typed, with the project’s zone for the ones it has by itself', () => {
		expect(link.map((f) => [f.prop, f.kind, f.nullable, f.date])).toEqual([
			['playerId', 'uuid', false, null],
			['teamId', 'uuid', false, null],
			['isPrimary', 'boolean', false, null],
			['startedAt', 'instant', true, 'timestamp'],
			['endedAt', 'instant', true, 'timestamp'],
			['sourcedFrom', 'string', true, null],
			['confidence', 'decimal', true, null],
			['matchedAt', 'instant', true, 'timestamp'],
			['joinedOn', 'date', false, null],
			['createdAt', 'instant', false, 'timestamp'],
			['updatedAt', 'instant', false, 'timestamp'],
		]);
		expect(field(link, 'joinedOn').from).toBe('player_team.fields.joined_on');
	});
});

describe('the shapes', () => {
	const account = entity('account', { name: { type: 'string', required: true }, founded_on: { type: 'date' } }, { shapes: { reference: ['name'] } });
	const vault = entity('vault', { key: { type: 'string' } }, { api: false });
	const order = entity(
		'order',
		{ title: { type: 'string' }, account_id: { type: 'uuid' }, vault_id: { type: 'uuid', nullable: true }, parent_id: { type: 'uuid', nullable: true } },
		{
			behaviors: ['timestamps'],
			shapes: { summary: ['title'] },
			relationships: {
				account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
				vault: { type: 'belongs_to', target: 'vault', foreign_key: 'vault_id' },
				parent: { type: 'belongs_to', target: 'order', foreign_key: 'parent_id' },
			},
		},
	);
	const line = entity(
		'line',
		{ sent_at: { type: 'datetime' } },
		{ relationships: { order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } } },
	);
	const rows = rowsOf([account, vault, order, line]);

	it('pick a shape’s columns, with the paging column', () => {
		expect(props(of(rows, 'order').summary)).toEqual(['id', 'title', 'createdAt']);
		expect(props(of(rows, 'account').reference)).toEqual(['id', 'name']);
		expect(of(rows, 'account').reference.hops).toEqual([]);
	});

	it('leave out a hop to an entity with no way in, and still give that entity its row', () => {
		expect(of(rows, 'order').detailed.hops.map((h) => h.key)).toEqual(['account', 'parent', 'lines']);
		expect(props(of(rows, 'vault').row)).toEqual(['id', 'key']);
	});

	it('end where a shape comes back to its own entity', () => {
		const parent = of(rows, 'order').detailed.hops.find((h) => h.key === 'parent')!;
		expect(parent).toMatchObject({ many: false, nullable: true, target: { entity: 'order', shape: 'reference', hops: [] } });
		// A part does not nest its owner again.
		expect(of(rows, 'order').detailed.hops.find((h) => h.key === 'lines')!.target.hops).toEqual([]);
	});

	it('give the dates of each path, `*` for each entry of a list', () => {
		expect(paths(of(rows, 'order').detailed)).toEqual([
			'createdAt:timestamptz',
			'updatedAt:timestamptz',
			'lines.*.sentAt:timestamptz',
		]);
		expect(paths(of(rows, 'order').summary)).toEqual(['createdAt:timestamptz']);
	});
});

// The same trees, held to the schemas the backend templates print for the same YAML.

interface ZodNode {
	_zod: { def: { type: string; shape?: Record<string, ZodNode>; innerType?: ZodNode; element?: ZodNode; entries?: Record<string, string>; values?: unknown[] } };
}

/** What a printed schema says of an answer, as one comparable value. */
function fromSchema(schema: ZodNode): unknown {
	let def = schema._zod.def;
	let nullable = false;
	if (def.type === 'nullable') {
		nullable = true;
		def = def.innerType!._zod.def;
	}
	const list = def.type === 'array';
	if (list) def = def.element!._zod.def;
	if (def.type === 'object') {
		return { nullable, list, object: Object.fromEntries(Object.entries(def.shape!).map(([k, v]) => [k, fromSchema(v)])) };
	}
	const type =
		def.type === 'enum' ? `one of ${Object.values(def.entries!)}` : def.type === 'literal' ? `one of ${def.values}` : def.type;
	return { nullable, list, type };
}

const TYPES: Partial<Record<RowField['kind'], string>> = { boolean: 'boolean', integer: 'number', json: 'unknown' };

/** The same value, from the derived tree. */
function fromNode(node: ShapeNode, nullable = false, list = false): unknown {
	return {
		nullable,
		list,
		object: Object.fromEntries([
			...node.fields.map((f) => [
				f.prop,
				{ nullable: f.nullable, list: f.isArray, type: f.date ? 'date' : f.choices ? `one of ${f.choices}` : (TYPES[f.kind] ?? 'string') },
			]),
			...node.hops.map((h) => [h.key, fromNode(h.target, h.nullable, h.many)]),
		]),
	};
}

/** The date paths of a printed schema. */
function datesOf(tree: unknown, at: string[] = []): string[] {
	const { object } = tree as { object: Record<string, { type?: string; list: boolean; object?: unknown }> };
	return Object.entries(object).flatMap(([key, v]) =>
		v.object ? datesOf(v, [...at, key, ...(v.list ? ['*'] : [])]) : v.type === 'date' ? [[...at, key].join('.')] : [],
	);
}

const readDir = (dir: string): Doc[] => {
	try {
		return readdirSync(dir)
			.filter((f) => f.endsWith('.yaml'))
			.sort()
			.map((f) => yaml.parse(readFileSync(join(dir, f), 'utf8')) as Doc);
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') return [];
		throw error;
	}
};

/** What the fixture sets lack: dates under a reference, a part and a part of a part, and a family with dates in both tables. */
const NESTED: Doc[] = [
	entity('account', { name: { type: 'string' }, founded_at: { type: 'datetime' } }, { shapes: { reference: ['founded_at'] } }),
	entity(
		'order',
		{ account_id: { type: 'uuid' } },
		{ behaviors: ['soft_delete'], relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } } },
	),
	entity(
		'line',
		{ sent_at: { type: 'datetime', timezone: false }, state: { type: 'enum', choices: ['a', 'b'] } },
		{ relationships: { order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } } },
	),
	entity(
		'mark',
		{ made_at: { type: 'datetime' }, due_on: { type: 'date' } },
		{ behaviors: ['timestamps'], relationships: { line: { type: 'part_of', target: 'line', foreign_key: 'line_id', inverse: 'marks' } } },
	),
	entity(
		'record',
		{ kind: { type: 'enum', choices: ['call', 'letter'], required: true }, happened_at: { type: 'datetime' } },
		{ discriminator: 'kind', behaviors: ['timestamps'] },
	),
	entity('call', { ended_at: { type: 'datetime' } }, { inherits: 'record' }),
	entity('letter', { posted_on: { type: 'date' } }, { inherits: 'record' }),
];

/** Every answer of every entity, held to the schema printed for it. Returns the date paths seen. */
async function holdToSchemas(set: DefinitionSet, rows: ProjectRows): Promise<string[]> {
	const names = set.entities.map((e) => e.entity.name);
	const files = renderAllBackendFiles(set, names);
	const load = async (file: string) => {
		const found = [...files.keys()].find((path) => path.endsWith(`/${file}`));
		if (!found) throw new Error(`no ${file} was rendered`);
		return (await evaluate(files, found)) as Record<string, ZodNode>;
	};
	const seen: string[] = [];
	for (const name of names) {
		const derived = of(rows, name);
		const Class = entityClassName(name);
		const dto = await load(`${kebab(name)}-output.dto.ts`);
		const shapes = await load(`${kebab(name)}.shapes.ts`);
		const reference = await load(`${kebab(name)}.reference.ts`);
		const output = dto[`${Class}OutputSchema`]!;
		const flat = set.entities.find((e) => e.entity.name === name)!.inherits !== undefined;
		const checks: [ShapeNode, ZodNode][] = [
			[derived.row, output],
			[derived.reference, reference[`${Class}ReferenceSchema`]!],
			// A family child's read routes answer with its output schema (S6).
			[derived.summary, flat ? output : shapes[`${Class}SummarySchema`]!],
			[derived.detailed, flat ? output : shapes[`${Class}DetailedSchema`]!],
		];
		for (const [node, schema] of checks) {
			const printed = fromSchema(schema);
			const at = `${name}.${node.shape}`;
			expect({ at, tree: fromNode(node) }).toEqual({ at, tree: printed });
			const found = datePaths(node).map((p) => p.path.join('.'));
			expect({ at, paths: [...found].sort() }).toEqual({ at, paths: datesOf(printed).sort() });
			seen.push(...found.map((p) => `${at} ${p}`));
		}
	}
	return seen;
}

describe('which answers hold custom fields', () => {
	const own = { custom_fields: true, tenant_scoped: true };
	const name = { type: 'string', required: true };
	const rows = rowsOf([
		entity('purchase', { title: name }, own),
		entity('purchase_line', { note: name }, { ...own, relationships: { purchase: { type: 'part_of', target: 'purchase', foreign_key: 'purchase_id', inverse: 'lines' } } }),
		entity('quote', { title: name, purchase_id: { type: 'uuid' } }, { ...own, shapes: { summary: ['title'] }, relationships: { purchase: { type: 'belongs_to', target: 'purchase', foreign_key: 'purchase_id' } } }),
		entity('offer', { title: name }, { ...own, shapes: { summary: ['title', 'fields'] } }),
		entity('plain', { title: name }),
	]);
	const holds = (entityName: string) => {
		const { row, reference, summary, detailed } = of(rows, entityName);
		return { row: row.customFields, reference: reference.customFields, summary: summary.customFields, detailed: detailed.customFields };
	};

	it('the row and every shape of an entity with them, and no reference', () => {
		expect(holds('purchase')).toEqual({ row: true, reference: false, summary: true, detailed: true });
		expect(of(rows, 'quote').detailed.hops[0]!.target.customFields).toBe(false);
	});

	it('a part nested in its owner', () => {
		expect(of(rows, 'purchase').detailed.hops[0]!.target).toMatchObject({ shape: 'asPart', customFields: true });
	});

	it('a declared summary only where it lists them', () => {
		expect(holds('quote')).toEqual({ row: true, reference: false, summary: false, detailed: true });
		expect(holds('offer').summary).toBe(true);
	});

	it('none without them', () => {
		expect(holds('plain')).toEqual({ row: false, reference: false, summary: false, detailed: false });
	});
});

describe('what is derived is what the HTTP schemas say', () => {
	for (const dir of ['test/smoke/fixtures-frontend', 'test/fixtures/inheritance']) {
		it(`over ${dir}`, async () => {
			const at = join(REPO_ROOT, dir);
			const set = parsedSet({ entities: readDir(join(at, 'entities')), junctions: readDir(join(at, 'junctions')) } as DefinitionSet);
			const seen = await holdToSchemas(set, rowsAt(at, join(at, 'entities'), join(at, 'junctions')));
			expect(seen.length).toBeGreaterThan(0);
		});
	}

	it('under references, parts and a family', async () => {
		const set = parsedSet({ entities: NESTED, junctions: [] } as unknown as DefinitionSet);
		const seen = await holdToSchemas(set, rowsOf(NESTED));
		for (const path of [
			'order.detailed account.foundedAt',
			'order.detailed lines.*.sentAt',
			'order.detailed lines.*.marks.*.madeAt',
			'call.detailed happenedAt',
			'call.detailed endedAt',
		]) {
			expect(seen).toContain(path);
		}
		// A day, under a part of a part and in a family child, is in no path.
		expect(seen.filter((path) => /(dueOn|postedOn)$/.test(path))).toEqual([]);
	});
});
