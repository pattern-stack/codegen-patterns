/**
 * The permission catalog (ADR-049 §4, ACCESS-1): which permissions exist, why, and what each generated operation
 * checks. Every case is a small closed set through the CLI's own loader.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readPermissionsOf, type OperationRequirement, type PermissionCatalog } from '../../../derived/access';
import { VERSION_OPERATIONS } from '../../../derived/api/versions';
import { _resetRegistryForTests, _unregisterLibraryPatternForTests, loadAppPatterns, registerLibraryPattern } from '../../../patterns/registry';
import { formatAccessTable, renderAccessMarkdown } from '../../../emitters/access';
import { accessOf, entity, junction, messages, names, partOf, type Doc } from './_access';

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
			// `count` and `exists`, from the library's base, which asks for it.
			'service:inherited',
			'service:inherited',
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

		// A kind of its own, so the `create` row alone gates it: the method that is printed asks for one permission.
		expect([upsertOf(access, 'visit').kind, upsertOf(access, 'tag').kind]).toEqual(['upsert_add', 'upsert_own']);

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
			['count', [{ permission: 'asset.read' }]],
			['exists', [{ permission: 'asset.read' }]],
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

describe('readPermissionsOf (ACCESS-2a)', () => {
	const access = accessOf(
		[
			entity('invoice'),
			partOf('line', 'invoice', 'lines'),
			partOf('line_tax', 'line', 'taxes'),
			partOf('note', 'invoice', 'notes', { permissions: ['delete'] }),
			...family,
			entity('hidden', { api: false }),
		],
		{},
		[junction('invoice', 'hidden')],
	);

	it("is the entity's own, a part's top owner's (whatever the part declares), a kind's own", () => {
		const read = (name: string) => readPermissionsOf(access.catalog, name).join(' and ');
		expect(['invoice', 'line', 'line_tax', 'note', 'document', 'memo', 'hidden'].map((e) => [e, read(e)])).toEqual([
			['invoice', 'invoice.read'],
			['line', 'invoice.read'],
			['line_tax', 'invoice.read'],
			['note', 'invoice.read'],
			['document', 'document.read'],
			['memo', 'memo.read'],
			['hidden', 'hidden.read'],
		]);
	});

	it("reads the catalog's requirement, never the owner chain again: an edited one is the answer", () => {
		const catalog = structuredClone(access.catalog);
		catalog.requirements.find((r) => r.entity === 'line' && r.kind === 'get')!.requires = [{ permission: 'elsewhere.read' }];
		expect(readPermissionsOf(catalog, 'line')).toEqual(['elsewhere.read']);
	});

	it('refuses a name that is no entity, a junction included, naming the entities', () => {
		expect(() => readPermissionsOf(access.catalog, 'invoice_hidden')).toThrow(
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

describe("a part's own `read` (ACCESS-2c-1)", () => {
	it("is refused: a part is read with its owner's permission", () => {
		const access = accessOf([entity('invoice'), partOf('invoice_note', 'invoice', 'notes', { permissions: ['read', 'delete'] })]);
		expect(messages(access, 'reference')).toEqual([
			'entity invoice_note: permissions[0]: invoice_note is a part, read with the permission of its invoice. Only a log (insert_only) or a version ' +
				'can have a read permission of its own. Make it an entity of its own, or drop the line.',
		]);
		// It takes nothing back from the invoice, and the part's own delete stays.
		expect(names(access).filter((n) => n.startsWith('invoice_note.'))).toEqual(['invoice_note.delete']);
		expect(readPermissionsOf(access.catalog, 'invoice_note')).toEqual(['invoice.read']);
	});

	it.each([
		['rows that are only ever added', partOf('invoice_event', 'invoice', 'events', { insert_only: true, permissions: ['read'] })],
		['a version', entity('invoice_event', { relationships: { invoice: { type: 'version_of', target: 'invoice', foreign_key: 'invoice_id', inverse: 'versions' } }, permissions: ['read'] })],
	])('is its own where the owner’s read leaves the part out: %s', (_what, part) => {
		const access = accessOf([entity('invoice'), part]);
		expect(messages(access, 'reference')).toEqual([]);
		expect(names(access)).toContain('invoice_event.read');
		expect(readPermissionsOf(access.catalog, 'invoice_event')).toEqual(['invoice_event.read']);
	});
});

describe('the operations on a version (VERSION-1)', () => {
	const version = (extra = {}) =>
		entity('price_list_version', { relationships: { price_list: { type: 'version_of', target: 'price_list', foreign_key: 'price_list_id', inverse: 'versions' } }, ...extra });
	const checks = (access: ReturnType<typeof accessOf>) =>
		access.catalog.requirements.filter((r) => r.kind === 'version_operation').map((r) => `${r.name}: ${perms(r).join(', ')}`);

	it("each checks the owner's update, or the version's own when it names one", () => {
		const all = VERSION_OPERATIONS.map((o) => o.name);
		expect(all).toContain('publish');
		expect(checks(accessOf([entity('price_list'), version()]))).toEqual(all.map((name) => `${name}: price_list.update`));
		// A new draft is a new version too, and making one is still the owner's `update`: whoever may only edit a version makes none.
		expect(checks(accessOf([entity('price_list'), version({ permissions: ['update'] })]))).toEqual(
			all.map((name) => `${name}: price_list_version.update${name === 'draftFrom' ? ', price_list.update' : ''}`),
		);
	});

	it('an action named like one is refused: it would be in the table, and the operation would never ask for it', () => {
		const access = accessOf([entity('price_list'), version({ permissions: ['publish', 'draft_from', 'approve'] })]);
		expect(messages(access, 'reference')).toEqual([
			"entity price_list_version: permissions[0]: codegen generates publish() for price_list_version, and it checks price_list.update, so a permission 'publish' would check nothing. Name an action of your own, or drop the line.",
			"entity price_list_version: permissions[1]: codegen generates draftFrom() for price_list_version, and it checks price_list.update, so a permission 'draft_from' would check nothing. Name an action of your own, or drop the line.",
		]);
		expect(names(access)).toContain('price_list_version.approve');
		expect(names(access)).not.toContain('price_list_version.publish');
	});
});

describe("a capability's forwarders (ACCESS-2c-1)", () => {
	const meeting = (extra = {}) => [
		entity('contact'),
		entity('meeting', { roles: { host: { target: 'contact', cardinality: 'one' } }, ...extra }, { patterns: ['Activity', 'Communication'] }),
	];

	it('are gated by the action their definition names, and none is left ungated', () => {
		const { catalog } = accessOf(meeting());
		for (const name of ['findByRole', 'participants']) {
			expect(catalog.requirements.find((r) => r.entity === 'meeting' && r.name === name)!.requires).toEqual([{ permission: 'meeting.read' }]);
		}
		expect(catalog.ungated.some((u) => u.kind === 'capability_forwarder')).toBe(false);
	});

	/** An asset with a capability of the app's own: a method for each action, on a base with two kinds. */
	const assets = (extra: Doc = {}, block: Doc = {}, image: Doc = {}) => {
		const forwarderMethods = (['read', 'create', 'update', 'delete'] as const).map((action) => ({ name: `${action}Old`, action }));
		registerLibraryPattern({ name: 'Retirement', kind: 'capability', mixin: 'WithRetirement', mixinImport: '@x/retirement', columnsRead: () => [], forwarderMethods });
		try {
			const kind = { kind: { type: 'enum', choices: ['image', 'sound'], required: true } };
			return accessOf([
				entity('asset', { discriminator: 'kind', fields: kind, ...extra }, { patterns: ['Retirement'], ...block }),
				entity('image', { inherits: 'asset' }, image),
				entity('sound', { inherits: 'asset' }, block),
			]);
		} finally {
			_unregisterLibraryPatternForTests('Retirement');
		}
	};

	it("one that changes rows is refused on a base whose kinds are asked for separately: it can't say whose row it reaches", () => {
		const refused = assets({ access: { grant_children_automatically: false } });
		expect(messages(refused, 'kind_unasked')).toEqual([
			"entity asset: patterns: updateOld(), from the capability 'Retirement', is an 'update' and asks for asset.update alone. A row of asset may be of the kind image or sound, " +
				"where image.update or sound.update has to be asked for too, and codegen can't tell which rows it reaches. Take 'updateOld' out of the capability's forwarderMethods, " +
				"which takes it off every entity that has 'Retirement', or give asset a second capability without it. Then write it on a subclass of AssetService: this.access.require('asset.update'), then the same for the kind of each row (this.repository.kindOf(id)), before it writes.",
			expect.stringContaining('asks for asset.delete alone. A row of asset may be of the kind image or sound, where image.delete or sound.delete has'),
		]);
		expect(refused.issues.filter((i) => i.rule === 'kind_unasked').map((i) => i.severity)).toEqual(['error', 'error']);
		// Only the kind a grant on the base doesn't reach is named.
		const elsewhere = messages(assets({}, { context: 'work' }, { context: 'archive' }), 'kind_unasked');
		expect(elsewhere).toHaveLength(2);
		expect(elsewhere[0]).toContain('of the kind image, where image.update has');
	});

	it('it is not where a grant on the base gives its kinds, nor with the writes off', () => {
		expect(messages(assets(), 'kind_unasked')).toEqual([]);
		expect(messages(assets({ access: { grant_children_automatically: false }, generate: { writes: false } }), 'kind_unasked')).toEqual([]);
	});
});

describe("a link's own service (ACCESS-2c-2)", () => {
	it("is no entity, and is listed with what the same operation asks through either end: a part's is its owner's", () => {
		const access = accessOf(
			[entity('account'), entity('contact'), partOf('note', 'account', 'remarks')],
			{},
			[junction('account', 'contact'), junction('note', 'contact'), junction('account', 'note')],
		);
		expect(access.links).toEqual([
			{ name: 'account_contact', ends: ['account', 'contact'], read: [['account.read'], ['contact.read']], write: [['account.update'], ['contact.update']] },
			{ name: 'account_note', ends: ['account', 'note'], read: [['account.read']], write: [['account.update']] },
			{ name: 'note_contact', ends: ['note', 'contact'], read: [['account.read'], ['contact.read']], write: [['account.update'], ['contact.update']] },
		]);
		// The same as on the ends' services, which is where it is read from.
		const attach = access.catalog.requirements.filter((r) => r.kind === 'junction_attach' && r.name.includes('ontact')).map((r) => r.requires[0]!.permission);
		expect(attach.every((p) => access.links[0]!.write.flat().includes(p))).toBe(true);
		expect(formatAccessTable(access)).toContain('  account_contact: read by account.read or contact.read; changed by account.update or contact.update');
		expect(renderAccessMarkdown(access)).toContain('| account_contact | account, contact | account.read, contact.read | account.update, contact.update |');
	});
});

describe('what one permission does not say (ACCESS-2c-2)', () => {
	const EAV = [
		entity('lead', { eav: true, behaviors: ['user_tracking'] }, { pattern: 'Integrated' }),
		entity('field_definition', { fields: { entity_type: { type: 'string', required: true }, key: { type: 'string', required: true } } }),
		entity('field_value', { eav_value_table: true, eav_definition_table: 'field_definition', fields: { entity_id: { type: 'uuid', required: true }, entity_type: { type: 'string', required: true }, field_definition_id: { type: 'uuid', required: true }, user_id: { type: 'uuid', required: true } } }),
	];
	const needs = (access: ReturnType<typeof accessOf>, name: string) => {
		const { requires } = access.catalog.requirements.find((r) => r.entity === 'lead' && r.name === name)!;
		return requires.map((q) => [q.permission, q.askedBy?.when ?? (q.askedBy ? 'always' : null)]);
	};

	it('custom fields: the operations that go through their service need its permissions too, and the printers say so', () => {
		const access = accessOf(EAV);
		const saved = [['field_value.create', 'custom fields are sent'], ['field_value.update', 'custom fields are sent']];
		expect(needs(access, 'findByIdWithFields')).toEqual([['lead.read', null], ['field_value.read', 'always']]);
		expect(needs(access, 'listWithFields')).toEqual([['lead.read', null], ['field_value.read', 'always']]);
		expect(needs(access, 'CreateLeadUseCase')).toEqual([['lead.create', null], ...saved]);
		expect(needs(access, 'UpdateLeadUseCase')).toEqual([['lead.update', null], ...saved]);
		expect(needs(access, 'create')).toEqual([['lead.create', null]]);
		expect(formatAccessTable(access)).toContain('  lead.CreateLeadUseCase needs lead.create, and field_value.create and field_value.update when custom fields are sent');
		expect(renderAccessMarkdown(access)).toContain('| `lead.findByIdWithFields` | lead.read, and field_value.read |');
		// The other way: that service asks nothing about the record.
		expect(access.alsoShown.find((s) => s.permission === 'field_value.read')!.shows).toEqual([{ entity: 'lead', ways: ["any lead's custom fields, by its id"] }]);
		expect(access.catalog.permissions.find((p) => p.name === 'field_value.update')!.note).toBe('It saves the custom fields of any lead, by its id, whoever may change that record.');
	});

	it('a sync saves them as the app itself: a role `system` that may not is said, naming what it lacks', () => {
		const synced = (actions: string[]) =>
			accessOf(EAV, {
				ownWork: { installed: new Set(['integration'] as const), namesItsTenant: { events: true, integration: true } },
				access: { roles: { system: { about: 's', grants: [{ entity: 'lead', actions: ['read'] }, ...(actions.length > 0 ? [{ entity: 'field_value', actions }] : [])] } } },
			});
		const [issue] = synced(['create']).issues.filter((i) => i.rule === 'synced_fields');
		expect(issue).toMatchObject({ severity: 'warning', at: 'access.roles' });
		expect(issue!.message).toContain("a sync saves the custom fields of lead as the role 'system', which doesn't hold field_value.update");
		expect(synced([]).issues.find((i) => i.rule === 'synced_fields')!.message).toContain('field_value.create and field_value.update');
		expect(synced(['create', 'update']).issues.filter((i) => i.rule === 'synced_fields')).toEqual([]);
	});

	it('a new draft copies the parts of a version, so it asks for the `create` one keeps for itself, however deep; nothing else about a version does', () => {
		const version = { relationships: { price_list: { type: 'version_of', target: 'price_list', foreign_key: 'price_list_id', inverse: 'versions' } } };
		const line = (permissions: string[]) => partOf('line', 'price_version', 'lines', { permissions });
		const requires = (lines: string[], deeper: string[]) => {
			const access = accessOf([entity('price_list'), entity('price_version', version), line(lines), partOf('surcharge', 'line', 'surcharges', { permissions: deeper })]);
			return Object.fromEntries(access.catalog.requirements.filter((r) => r.kind === 'version_operation').map((r) => [r.name, perms(r).join(', ')]));
		};
		const plain = requires([], []);
		expect(new Set(Object.values(plain))).toEqual(new Set(['price_list.update']));
		expect(requires(['create'], [])).toEqual({ ...plain, draftFrom: 'price_list.update, line.create' });
		expect(requires([], ['create', 'delete'])).toEqual({ ...plain, draftFrom: 'price_list.update, surcharge.create' });
	});

	it('and the `create` the version keeps for itself, with nothing under it too: nobody may make a version means nobody drafts one', () => {
		const version = (permissions: string[]) =>
			entity('edition', { permissions, relationships: { task: { type: 'version_of', target: 'task', foreign_key: 'task_id', inverse: 'editions' } } });
		const drafts = (permissions: string[], below: Parameters<typeof accessOf>[0] = []) => {
			const access = accessOf([entity('task'), version(permissions), ...below], {
				access: {
					roles: { member: { about: 'm', grants: [{ entity: 'task', actions: ['read', 'create', 'update', 'delete'] }] } },
					...(permissions.length > 0 ? { nobody: permissions.map((action) => `edition.${action}`) } : {}),
				},
			});
			const draft = access.catalog.requirements.find((r) => r.entity === 'edition' && r.layer === 'service' && r.name === 'draftFrom')!;
			const held = new Set(access.table.ticks.map((tick) => tick.permission));
			return { access, asks: perms(draft), somebodyCan: perms(draft).every((p) => held.has(p)) };
		};
		const kept = drafts(['create']);
		expect(kept).toMatchObject({ asks: ['task.update', 'edition.create'], somebodyCan: false });
		expect(drafts(['create'], [partOf('caption', 'edition', 'captions')]).asks).toEqual(['task.update', 'edition.create']);
		expect(formatAccessTable(kept.access)).toContain('  edition.draftFrom needs task.update, and edition.create for the edition rows it copies');
		// A version that keeps nothing for itself is its owner's to change, and a draft is such a change.
		expect(drafts([])).toMatchObject({ asks: ['task.update'], somebodyCan: true });
	});

	it('nor is a new draft a way to add a kind: it copies the kinds of a part too, so it asks what creating one asks', () => {
		const version = { relationships: { price_list: { type: 'version_of', target: 'price_list', foreign_key: 'price_list_id', inverse: 'versions' } } };
		const clause = (extra: object) => partOf('clause', 'price_version', 'clauses', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo', 'text'], required: true } }, ...extra });
		const draftFrom = (clauseIs: object, memoIs: object) => {
			const access = accessOf([entity('price_list'), entity('price_version', version), clause(clauseIs), entity('memo', { inherits: 'clause', ...memoIs })]);
			const of = (name: string, method: string) => perms(access.catalog.requirements.find((r) => r.entity === name && r.layer === 'service' && r.name === method)!);
			return { access, memo: of('memo', 'create'), draft: of('price_version', 'draftFrom'), publish: of('price_version', 'publish') };
		};
		// The kinds told apart; and one that keeps `create` for itself.
		const apart = draftFrom({ access: { grant_children_automatically: false } }, {});
		expect([apart.memo, apart.draft, apart.publish]).toEqual([['price_list.update', 'memo.create'], ['price_list.update', 'memo.create'], ['price_list.update']]);
		const kept = draftFrom({}, { permissions: ['create'] });
		expect([kept.memo, kept.draft]).toEqual([['memo.create'], ['price_list.update', 'memo.create']]);
		// One that asks nothing of its own adds nothing.
		expect(draftFrom({}, {}).draft).toEqual(['price_list.update']);
		// And it is said, where whoever writes `nobody: [memo.create]` looks.
		expect(formatAccessTable(apart.access)).toContain('  price_version.draftFrom needs price_list.update, and memo.create for the memo rows it copies');
		expect(renderAccessMarkdown(apart.access)).toContain('| `price_version.draftFrom` | price_list.update, and memo.create for the memo rows it copies |');
	});

	it('a delete a part keeps for itself: its owner’s takes it too, and it says so', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_note', 'invoice', 'notes', { permissions: ['delete'] })]);
		expect(access.catalog.permissions.find((p) => p.name === 'invoice_note.delete')!.note).toBe('Deleting the invoice takes it too, and asks for invoice.delete alone.');
		expect(formatAccessTable(access).join('\n')).toContain('Beside a permission\n  invoice_note.delete: Deleting the invoice takes it too');
	});
});

describe('what a service has from a base class (ACCESS-2c-2)', () => {
	afterEach(() => _resetRegistryForTests());
	const spine = (extra: object) => async () => {
		const dir = mkdtempSync(join(tmpdir(), 'access-pattern-'));
		try {
			writeFileSync(join(dir, 'crm.pattern.mjs'), `export const CrmPattern = ${JSON.stringify({ name: 'Crm', kind: 'domain', serviceClass: 'CrmService', serviceImport: '@/crm-service', ...extra })};\n`);
			const loaded = await loadAppPatterns([join(dir, '*.pattern.mjs')], dir);
			expect(loaded.errors).toEqual([]);
			return accessOf([entity('lead', {}, { pattern: 'Crm' })]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const reads = (catalog: PermissionCatalog) => catalog.requirements.filter((r) => r.kind === 'inherited').map((r) => [r.name, r.requires.map((q) => q.permission)]);

	it("the library's own reads are gated by `read`, on an entity with its writes off too, and nothing is left ungated", () => {
		const { catalog } = accessOf([entity('audit_entry', { generate: { writes: false } })]);
		expect(reads(catalog)).toEqual([['count', ['audit_entry.read']], ['exists', ['audit_entry.read']]]);
		expect(catalog.ungated).toEqual([]);
	});

	it("an app's base under a library one: its own methods are listed as ungated, the library's are gated whether or not its pattern lists them", async () => {
		const access = await spine({ extends: ['Integrated'], serviceInheritedMethods: ['findByOwner, count'] })();
		const { catalog } = access;
		expect(reads(catalog).map(([name]) => name).sort()).toEqual(['count', 'exists', 'findByExternalId', 'findManyByExternalIds']);
		expect(catalog.ungated.map((u) => u.name)).toEqual(['findByOwner']);
		expect(formatAccessTable(access)).toContain('Not gated by codegen (1 service method)');
		expect(renderAccessMarkdown(access)).toContain('## Not gated by codegen');
		expect(catalog.ungated[0]!.reason).toContain('Start it with this.requireRead()');
	});

	it("an app's base whose pattern names no library one: `count` and `exists` are the library's all the same, and the rest it lists is its own", async () => {
		const { catalog } = await spine({ serviceInheritedMethods: ['findByExternalId'] })();
		expect(reads(catalog).map(([name]) => name)).toEqual(['count', 'exists']);
		expect(catalog.ungated.map((u) => u.name)).toEqual(['findByExternalId']);
	});
});
