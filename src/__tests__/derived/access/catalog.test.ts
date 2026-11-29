/**
 * The permission catalog (ADR-049 §4, ACCESS-1): which permissions exist, why, and what each generated operation
 * checks. Every case is a small closed set through the CLI's own loader.
 */

import { describe, expect, it } from 'bun:test';

import { accessOf, entity, messages, names, partOf } from './_access';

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
		// The service's reads and the two read use cases.
		expect(read.gates.map((g) => `${g.layer}:${g.kind}`)).toEqual(['service:read', 'service:read', 'service:read', 'use_case:find_by_id', 'use_case:list']);
		expect(access.catalog.permissions[1]!.gates.map((g) => `${g.layer}:${g.kind}`)).toEqual(['use_case:create']);
	});

	it('`generate: { writes: false }` gives no write permission', () => {
		const access = accessOf([entity('audit_entry', { generate: { writes: false } })]);
		expect(names(access)).toEqual(['audit_entry.read']);
		expect(access.catalog.requirements.every((r) => r.requires.join() === 'audit_entry.read')).toBe(true);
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
		expect(access.issues).toEqual([]);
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
		expect(line.map((r) => [r.kind, r.requires, r.through])).toEqual([
			['find_by_id', ['invoice.read'], ['invoice_line', 'invoice']],
			['list', ['invoice.read'], ['invoice_line', 'invoice']],
			['create', ['invoice.update'], ['invoice_line', 'invoice']],
			['update', ['invoice.update'], ['invoice_line', 'invoice']],
			['delete', ['invoice.update'], ['invoice_line', 'invoice']],
		]);
		// The owner's permission lists the part's operations among what it gates.
		const update = access.catalog.permissions.find((p) => p.name === 'invoice.update')!;
		expect(update.gates.filter((g) => g.entity === 'invoice_line').map((g) => g.kind)).toEqual(['create', 'update', 'delete']);
	});

	it('a chain resolves to the top owner', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_line', 'invoice', 'lines'), partOf('line_tax', 'invoice_line', 'taxes')]);
		expect(names(access)).toEqual(['invoice.read', 'invoice.create', 'invoice.update', 'invoice.delete']);
		const tax = access.catalog.requirements.find((r) => r.entity === 'line_tax' && r.kind === 'delete')!;
		expect(tax.requires).toEqual(['invoice.update']);
		expect(tax.through).toEqual(['line_tax', 'invoice_line', 'invoice']);
	});

	it('a part that declares a built-in action gets its own permission for it, and still follows its owner for the rest', () => {
		const access = accessOf([entity('invoice'), partOf('invoice_note', 'invoice', 'notes', { permissions: ['delete'] })]);
		expect(names(access)).toEqual(['invoice.read', 'invoice.create', 'invoice.update', 'invoice.delete', 'invoice_note.delete']);
		const own = access.catalog.permissions.find((p) => p.name === 'invoice_note.delete')!;
		expect(own.origin).toMatchObject({ from: 'yaml', at: { path: ['permissions', 0] } });
		const note = access.catalog.requirements.filter((r) => r.entity === 'invoice_note' && r.layer === 'use_case');
		expect(note.map((r) => [r.kind, r.requires])).toEqual([
			['find_by_id', ['invoice.read']],
			['list', ['invoice.read']],
			['create', ['invoice.update']],
			['update', ['invoice.update']],
			['delete', ['invoice_note.delete']],
		]);
		expect(access.issues).toEqual([]);
	});

	it("a part's own action stops a chain below it", () => {
		const access = accessOf([
			entity('invoice'),
			partOf('invoice_line', 'invoice', 'lines', { permissions: ['update'] }),
			partOf('line_tax', 'invoice_line', 'taxes'),
		]);
		expect(access.catalog.requirements.find((r) => r.entity === 'line_tax' && r.kind === 'delete')!.requires).toEqual(['invoice_line.update']);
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
		expect(upsert.requires).toEqual(['catalog_entry.create', 'catalog_entry.update']);
	});
});

describe('what is not gated yet', () => {
	it("a capability's forwarders are listed with the reason, and gate nothing", () => {
		const access = accessOf([
			entity('contact'),
			entity('meeting', { roles: { host: { target: 'contact', cardinality: 'one' } } }, { patterns: ['Activity', 'Communication'] }),
		]);
		expect(access.catalog.ungated.map((u) => `${u.entity}.${u.name} (${u.kind})`)).toEqual([
			'meeting.findByRole (capability_forwarder)',
			'meeting.participants (capability_forwarder)',
		]);
		expect(access.catalog.ungated[0]!.reason).toContain('ACCESS-2');
		expect(access.catalog.requirements.some((r) => r.name === 'findByRole')).toBe(false);
	});

	it('a plain entity has nothing ungated', () => {
		expect(accessOf([entity('task')]).catalog.ungated).toEqual([]);
	});
});
