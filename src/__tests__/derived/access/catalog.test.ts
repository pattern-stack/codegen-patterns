/**
 * The permission catalog (ADR-049 §4, ACCESS-1): which permissions exist, why, and what each generated operation
 * checks. Every case is a small closed set through the CLI's own loader.
 */

import { describe, expect, it } from 'bun:test';

import { readPermissionOf, type OperationRequirement } from '../../../derived/access';
import { accessOf, entity, junction, messages, names, partOf } from './_access';

/** The permissions an operation checks, by name. */
const perms = (r: OperationRequirement) => r.requires.map((q) => q.permission);

const family = [
	entity('document', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo', 'letter'], required: true } } }),
	entity('memo', { inherits: 'document' }),
];

describe('which permissions exist', () => {
	it('a plain entity has the four built-in ones, each with the operations it gates', () => {
		const access = accessOf([entity('task')]);
		expect(names(access)).toEqual(['task.read', 'task.create', 'task.update', 'task.delete']);
		const read = access.catalog.permissions[0]!;
		expect(read.origin).toEqual({ from: 'action', action: 'read' });
		expect(read.about).toBe('See it.');
		// The service's three plain reads, its two API reads (LAYER-2), and the two read use cases.
		expect(read.gates.map((g) => `${g.layer}:${g.kind}`)).toEqual([
			'service:read',
			'service:read',
			'service:read',
			'service:get',
			'service:page',
			'use_case:find_by_id',
			'use_case:list',
		]);
		expect(access.catalog.permissions[1]!.gates.map((g) => `${g.layer}:${g.kind}`)).toEqual(['service:create', 'use_case:create']);
	});

	it('`generate: { writes: false }` gives no write permission', () => {
		const access = accessOf([entity('audit_entry', { generate: { writes: false } })]);
		expect(names(access)).toEqual(['audit_entry.read']);
		expect(access.catalog.requirements.every((r) => perms(r).join() === 'audit_entry.read')).toBe(true);
	});

	it('nor with a natural key: the upsert goes with the rest (LAYER-3b)', () => {
		const keyed = {
			fields: { source: { type: 'string', required: true } },
			unique_indexes: [{ fields: ['source'], natural_key: true }],
		};
		expect(names(accessOf([entity('audit_entry', keyed)]))).toEqual(['audit_entry.read', 'audit_entry.create', 'audit_entry.update', 'audit_entry.delete']);
		expect(names(accessOf([entity('audit_entry', { ...keyed, generate: { writes: false } })]))).toEqual(['audit_entry.read']);
	});

	it("a kind with writes off has only `read`, unless its writable base checks its permissions (LAYER-3b)", () => {
		const set = (grantChildren: boolean) => [
			entity('asset', {
				discriminator: 'kind',
				fields: { kind: { type: 'enum', choices: ['image', 'upload'], required: true } },
				access: { grant_children_automatically: grantChildren },
			}),
			entity('image', { inherits: 'asset', generate: { writes: false } }),
		];
		const ofImage = (grantChildren: boolean) => names(accessOf(set(grantChildren))).filter((n) => n.startsWith('image.'));
		expect(ofImage(true)).toEqual(['image.read']);
		// The base's own update and delete reach an image's row, and check the image's permission there.
		expect(ofImage(false)).toEqual(['image.read', 'image.update', 'image.delete']);
	});

	it('a base whose every kind has a child has no create; its kind has all four', () => {
		const access = accessOf([
			entity('document', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo'], required: true } } }),
			entity('memo', { inherits: 'document' }),
		]);
		expect(names(access)).toEqual(['document.read', 'document.update', 'document.delete', 'memo.read', 'memo.create', 'memo.update', 'memo.delete']);
	});

	it('a declared action is a permission with the YAML that declared it and nothing generated behind it', () => {
		const access = accessOf([entity('task', { permissions: ['reassign', { name: 'escalate', about: 'Send it up a level.' }] })]);
		expect(names(access)).toEqual(['task.read', 'task.create', 'task.update', 'task.delete', 'task.reassign', 'task.escalate']);
		const [reassign, escalate] = access.catalog.permissions.slice(4);
		expect(reassign).toMatchObject({ builtIn: false, about: '', gates: [], origin: { from: 'yaml', at: { doc: { kind: 'entity', name: 'task' }, path: ['permissions', 0] } } });
		expect(escalate).toMatchObject({ about: 'Send it up a level.', origin: { from: 'yaml', at: { path: ['permissions', 1] } } });
		expect(messages(access, 'reference')).toEqual([]);
	});

	it('a built-in action declared on an entity that is not a part is refused, naming it', () => {
		const access = accessOf([entity('task', { permissions: ['delete'] })]);
		expect(messages(access, 'reference')).toEqual([
			"entity task: permissions[0]: 'delete' is a built-in action, so task has task.delete whenever it has an operation delete gates. " +
				'List only actions of your own (a part may name a built-in action to get its own permission for it).',
		]);
		// The built-in permission is still derived from the operations.
		expect(names(access)).toContain('task.delete');
	});

	it('carries the entity context on each permission', () => {
		const access = accessOf([entity('task', {}, { context: 'work' }), entity('note')]);
		expect(access.catalog.permissions.map((p) => p.context)).toEqual([undefined, undefined, undefined, undefined, 'work', 'work', 'work', 'work']);
	});
});

describe('parts follow their owner', () => {
	const set = [entity('invoice'), partOf('invoice_line', 'invoice', 'lines')];

	it('a part has no permission of its own', () => {
		expect(names(accessOf(set))).toEqual(['invoice.read', 'invoice.create', 'invoice.update', 'invoice.delete']);
	});

	it("a part's read checks the owner's read, and every write the owner's update", () => {
		const access = accessOf(set);
		const line = access.catalog.requirements.filter((r) => r.entity === 'invoice_line' && r.layer === 'use_case');
		const through = ['invoice_line', 'invoice'];
		expect(line.map((r) => [r.kind, r.requires])).toEqual([
			['find_by_id', [{ permission: 'invoice.read', through }]],
			['list', [{ permission: 'invoice.read', through }]],
			['create', [{ permission: 'invoice.update', through }]],
			['update', [{ permission: 'invoice.update', through }]],
			['delete', [{ permission: 'invoice.update', through }]],
		]);
		// The owner's permission lists the part's operations among what it gates.
		const update = access.catalog.permissions.find((p) => p.name === 'invoice.update')!;
		expect(update.gates.filter((g) => g.entity === 'invoice_line').map((g) => `${g.layer}:${g.kind}`)).toEqual([
			'service:create',
			'service:update',
			'service:delete',
			'use_case:create',
			'use_case:update',
			'use_case:delete',
		]);
	});

	it('a chain resolves to the top owner', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_line', 'invoice', 'lines'), partOf('line_tax', 'invoice_line', 'taxes')]);
		expect(names(access)).toEqual(['invoice.read', 'invoice.create', 'invoice.update', 'invoice.delete']);
		const tax = access.catalog.requirements.find((r) => r.entity === 'line_tax' && r.kind === 'delete')!;
		expect(tax.requires).toEqual([{ permission: 'invoice.update', through: ['line_tax', 'invoice_line', 'invoice'] }]);
	});

	it('a part that declares a built-in action gets its own permission for it, and still follows its owner for the rest', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_note', 'invoice', 'notes', { permissions: ['delete'] })]);
		expect(names(access)).toEqual(['invoice.read', 'invoice.create', 'invoice.update', 'invoice.delete', 'invoice_note.delete']);
		const own = access.catalog.permissions.find((p) => p.name === 'invoice_note.delete')!;
		expect(own.origin).toMatchObject({ from: 'yaml', at: { path: ['permissions', 0] } });
		const note = access.catalog.requirements.filter((r) => r.entity === 'invoice_note' && r.layer === 'use_case');
		expect(note.map((r) => [r.kind, perms(r)])).toEqual([
			['find_by_id', ['invoice.read']],
			['list', ['invoice.read']],
			['create', ['invoice.update']],
			['update', ['invoice.update']],
			['delete', ['invoice_note.delete']],
		]);
		expect(messages(access, 'reference')).toEqual([]);
	});

	it("a part's own action stops a chain below it", () => {
		const access = accessOf([
			entity('invoice'),
			partOf('invoice_line', 'invoice', 'lines', { permissions: ['update'] }),
			partOf('line_tax', 'invoice_line', 'taxes'),
		]);
		expect(access.catalog.requirements.find((r) => r.entity === 'line_tax' && r.kind === 'delete')!.requires).toEqual([
			{ permission: 'invoice_line.update', through: ['line_tax', 'invoice_line'] },
		]);
	});

	it('a read-only owner still has `update` when a part of it can be written: something must gate that write', () => {
		const access = accessOf([entity('invoice', { generate: { writes: false } }), partOf('invoice_line', 'invoice', 'lines')]);
		expect(names(access)).toEqual(['invoice.read', 'invoice.update']);
		expect(access.catalog.permissions[1]!.gates.every((g) => g.entity === 'invoice_line')).toBe(true);
	});

	it('a part that declares a built-in action it has no operation for is refused', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_note', 'invoice', 'notes', { generate: { writes: false }, permissions: ['delete'] })]);
		expect(messages(access, 'reference')).toEqual([
			"entity invoice_note: permissions[0]: the part invoice_note declares its own 'delete', but it has no generated operation delete gates, so invoice_note.delete would check nothing.",
		]);
	});

	it('a part can declare an action of its own beside the ones it follows', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_line', 'invoice', 'lines', { permissions: ['discount'] })]);
		expect(names(access)).toContain('invoice_line.discount');
	});
});

describe('families and what the table reads', () => {
	it('a child has its own permissions; the base knows its kinds and that it grants them by default', () => {
		const access = accessOf(family);
		const byName = Object.fromEntries(access.catalog.entities.map((e) => [e.name, e]));
		expect(byName.document).toMatchObject({ children: ['memo'], grantChildrenAutomatically: true });
		expect(byName.memo).toMatchObject({ base: 'document', children: [] });
		// Only a base carries the flag.
		expect('grantChildrenAutomatically' in byName.memo!).toBe(false);
	});

	it('`access: { grant_children_automatically: false }` on the base is carried', () => {
		const access = accessOf([{ ...family[0]!, access: { grant_children_automatically: false } }, family[1]!]);
		expect(access.catalog.entities.find((e) => e.name === 'document')!.grantChildrenAutomatically).toBe(false);
	});

	it("a natural-key upsert needs both create and update", () => {
		const access = accessOf([
			entity('catalog_entry', {
				fields: { sku: { type: 'string', required: true } },
				unique_indexes: [{ fields: ['sku'], natural_key: true }],
			}),
		]);
		const upsert = access.catalog.requirements.find((r) => r.name === 'upsertByNaturalKey')!;
		expect(upsert.requires).toEqual([{ permission: 'catalog_entry.create' }, { permission: 'catalog_entry.update' }]);
	});

	it('an upsert of rows that are only ever added needs create alone, so a log has no update nobody can use (VERSION-1)', () => {
		const key = { unique_indexes: [{ fields: ['name'], natural_key: true }] };
		const upsertOf = (access: ReturnType<typeof accessOf>, name: string) => access.catalog.requirements.find((r) => r.entity === name && r.name === 'upsertByNaturalKey')!;
		const access = accessOf([entity('visit', { insert_only: true, ...key }), entity('tag', key)]);
		expect(names(access)).toEqual(['tag.read', 'tag.create', 'tag.update', 'tag.delete', 'visit.read', 'visit.create']);
		expect(upsertOf(access, 'visit').requires).toEqual([{ permission: 'visit.create' }]);
		expect(perms(upsertOf(access, 'tag'))).toEqual(['tag.create', 'tag.update']);

		// With its writes off the service has no `create` and so no upsert (LAYER-3b): there is nothing to permit but a read.
		const quiet = accessOf([entity('visit', { insert_only: true, generate: { writes: false }, ...key })]);
		expect(names(quiet)).toEqual(['visit.read']);
		expect(quiet.catalog.requirements.filter((r) => r.name === 'upsertByNaturalKey')).toEqual([]);

		// A log that is a part: adding to it changes its owner, as adding any part does.
		const part = accessOf([entity('task'), partOf('change', 'task', 'changes', { insert_only: true, unique_indexes: [{ fields: ['task_id', 'name'], natural_key: true }] })]);
		expect(names(part)).toEqual(['task.read', 'task.create', 'task.update', 'task.delete']);
		expect(perms(upsertOf(part, 'change'))).toEqual(['task.update']);
	});

	it("each permission of an upsert on a part says its own path: the part's own create, the owner's update", () => {
		const access = accessOf([
			entity('invoice'),
			partOf('invoice_line', 'invoice', 'lines', {
				permissions: ['create'],
				fields: { sku: { type: 'string', required: true } },
				unique_indexes: [{ fields: ['sku'], natural_key: true }],
			}),
		]);
		const upsert = access.catalog.requirements.find((r) => r.entity === 'invoice_line' && r.name === 'upsertByNaturalKey')!;
		expect(upsert.requires).toEqual([
			{ permission: 'invoice_line.create' },
			{ permission: 'invoice.update', through: ['invoice_line', 'invoice'] },
		]);
	});
});

describe('a base that does not grant its kinds automatically', () => {
	const asset = (grantChildren: boolean) => [
		entity('asset', {
			discriminator: 'kind',
			fields: { kind: { type: 'enum', choices: ['image', 'upload'], required: true } },
			access: { grant_children_automatically: grantChildren },
		}),
		entity('image', { inherits: 'asset' }),
	];
	const onImage = (action: string) => ({ discriminator: 'kind', value: 'image', entity: 'image', label: `image.${action} on a row whose kind is image` });

	it("each base operation that reaches a kind's row also checks the kind's permission, on a row of that kind", () => {
		const access = accessOf(asset(false));
		const base = access.catalog.requirements.filter((r) => r.entity === 'asset');
		expect(base.map((r) => [r.name, r.requires])).toEqual([
			// The base's own reads return its own columns only.
			['findById', [{ permission: 'asset.read' }]],
			['findByIds', [{ permission: 'asset.read' }]],
			['list', [{ permission: 'asset.read' }]],
			['findAllKinds', [{ permission: 'asset.read' }, { permission: 'image.read', onRowKind: onImage('read') }]],
			['findKindById', [{ permission: 'asset.read' }, { permission: 'image.read', onRowKind: onImage('read') }]],
			['listKind', [{ permission: 'asset.read' }, { permission: 'image.read', onRowKind: onImage('read') }]],
			['countKind', [{ permission: 'asset.read' }, { permission: 'image.read', onRowKind: onImage('read') }]],
			['findOrphans', [{ permission: 'asset.read' }]],
			// A base creates only its base-only kinds.
			['create', [{ permission: 'asset.create' }]],
			['update', [{ permission: 'asset.update' }, { permission: 'image.update', onRowKind: onImage('update') }]],
			['delete', [{ permission: 'asset.delete' }, { permission: 'image.delete', onRowKind: onImage('delete') }]],
			// The API reads (LAYER-2) read the base's own shape: its columns and references, never a kind's row.
			['get', [{ permission: 'asset.read' }]],
			['page', [{ permission: 'asset.read' }]],
			['FindAssetByIdUseCase', [{ permission: 'asset.read' }]],
			['ListAssetsUseCase', [{ permission: 'asset.read' }]],
			['CreateAssetUseCase', [{ permission: 'asset.create' }]],
			['UpdateAssetUseCase', [{ permission: 'asset.update' }, { permission: 'image.update', onRowKind: onImage('update') }]],
			['DeleteAssetUseCase', [{ permission: 'asset.delete' }, { permission: 'image.delete', onRowKind: onImage('delete') }]],
		]);
		// The kind's permission lists the base operation among what it gates.
		const imageDelete = access.catalog.permissions.find((p) => p.name === 'image.delete')!;
		expect(imageDelete.gates.map((g) => `${g.entity}.${g.name}`)).toEqual(['asset.delete', 'asset.DeleteAssetUseCase', 'image.delete', 'image.DeleteImageUseCase']);
	});

	it('with the flag on, a grant on the base covers its kinds, so its operations check the base only', () => {
		const access = accessOf(asset(true));
		expect(access.catalog.requirements.some((r) => r.requires.some((q) => q.onRowKind !== undefined))).toBe(false);
	});
});

describe('readPermissionOf (ACCESS-2a)', () => {
	const access = accessOf(
		[
			entity('invoice'),
			partOf('line', 'invoice', 'lines'),
			partOf('line_tax', 'line', 'taxes'),
			partOf('note', 'invoice', 'notes', { permissions: ['read'] }),
			...family,
			entity('hidden', { api: false }),
		],
		{},
		[junction('invoice', 'hidden')],
	);

	it("is the entity's own, a part's top owner's, a part's own when it declares it, a kind's own", () => {
		const read = (name: string) => readPermissionOf(access.catalog, name);
		expect(['invoice', 'line', 'line_tax', 'note', 'document', 'memo', 'hidden'].map((e) => [e, read(e)])).toEqual([
			['invoice', 'invoice.read'],
			['line', 'invoice.read'],
			['line_tax', 'invoice.read'],
			['note', 'note.read'],
			['document', 'document.read'],
			['memo', 'memo.read'],
			['hidden', 'hidden.read'],
		]);
	});

	it("reads the catalog's requirement, never the owner chain again: an edited one is the answer", () => {
		const catalog = structuredClone(access.catalog);
		catalog.requirements.find((r) => r.entity === 'line' && r.kind === 'get')!.requires = [{ permission: 'elsewhere.read' }];
		expect(readPermissionOf(catalog, 'line')).toBe('elsewhere.read');
	});

	it('refuses a name that is no entity, a junction included, naming the entities', () => {
		expect(() => readPermissionOf(access.catalog, 'invoice_hidden')).toThrow(
			/'invoice_hidden' has no permission to read it: it is not an entity\. Entities: document, hidden, invoice, [^]*A junction is read through one of its parents/,
		);
	});
});

describe('junctions gate their parents', () => {
	it("a junction's fan-out onto a parent checks the parent's update to change links and its read to list them", () => {
		const access = accessOf([entity('post'), entity('tag')], {}, [junction('post', 'tag')]);
		const ofKind = (entity: string, kind: string) =>
			access.catalog.requirements.filter((r) => r.entity === entity && r.kind === kind).map((r) => `${r.name}: ${perms(r).join(', ')}`);
		for (const [parent] of [['post'], ['tag']] as const) {
			expect(ofKind(parent, 'junction_attach').length).toBeGreaterThan(0);
			expect(ofKind(parent, 'junction_attach').every((l) => l.endsWith(`: ${parent}.update`))).toBe(true);
			expect(ofKind(parent, 'junction_detach').every((l) => l.endsWith(`: ${parent}.update`))).toBe(true);
			expect(ofKind(parent, 'junction_list').length).toBeGreaterThan(0);
			expect(ofKind(parent, 'junction_list').every((l) => l.endsWith(`: ${parent}.read`))).toBe(true);
		}
		// A junction is not an entity: it has no permission of its own.
		expect(names(access).filter((n) => n.startsWith('post_tag'))).toEqual([]);
	});

	it('a `writes: false` parent of a junction keeps `update`: the attach and detach methods are callable', () => {
		const access = accessOf([entity('post'), entity('tag', { generate: { writes: false } })], {}, [junction('post', 'tag')]);
		expect(names(access).filter((n) => n.startsWith('tag.'))).toEqual(['tag.read', 'tag.update']);
	});
});

describe('what is not gated yet', () => {
	it("a capability's forwarders are listed with the reason, and gate nothing", () => {
		const access = accessOf([
			entity('contact'),
			entity('meeting', { roles: { host: { target: 'contact', cardinality: 'one' } } }, { patterns: ['Activity', 'Communication'] }),
		]);
		const forwarders = access.catalog.ungated.filter((u) => u.kind === 'capability_forwarder');
		expect(forwarders.map((u) => `${u.entity}.${u.name}`)).toEqual(['meeting.findByRole', 'meeting.participants']);
		expect(forwarders[0]!.reason).toContain('ACCESS-2');
		expect(access.catalog.requirements.some((r) => r.name === 'findByRole')).toBe(false);
	});

	it("the pattern's base-class methods an entity's service has without generating them are listed too", () => {
		const access = accessOf([entity('audit_entry', { generate: { writes: false } })]);
		const inherited = access.catalog.ungated.filter((u) => u.kind === 'inherited');
		// No write among them: `BaseService` has no public one (LAYER-3b).
		expect(inherited.map((u) => u.name)).toEqual(['count', 'exists']);
		expect(inherited.every((u) => u.entity === 'audit_entry' && u.layer === 'service')).toBe(true);
		expect(inherited[0]!.reason).toContain("inherits from its pattern's base class");
	});
});