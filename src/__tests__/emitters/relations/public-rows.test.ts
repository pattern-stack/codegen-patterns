/** What `public.ts` says each entity shows: the columns `outputColumns` leaves, and the relations a row may hold. */
import { describe, expect, it } from 'bun:test';

import { buildRelationGraph } from '../../../emitters/relations/build-graph';
import { derivePublicRows, renderPublicRows } from '../../../emitters/relations/emit-public';
import type { DefinitionSet } from '../../derived/_inputs';
import { publicRowsContext } from '../../derived/_public-rows';
import { publicRow } from '../../../../runtime/http/output';

const str = { type: 'string' };
const SET = {
	entities: [
		{
			entity: { name: 'contact', plural: 'contacts' },
			behaviors: ['external_id_tracking'],
			tenant_scoped: true,
			fields: { name: str },
			relationships: { vault: { type: 'belongs_to', target: 'vault', foreign_key: 'vault_id', nullable: true } },
		},
		{ entity: { name: 'vault', plural: 'vaults' }, api: false, tenant_scoped: true, fields: { key_encrypted: str, label: str } },
		{ entity: { name: 'message', plural: 'messages' }, discriminator: 'kind', tenant_scoped: true, custom_fields: true, fields: { kind: { type: 'enum', choices: ['letter'] } } },
		{
			entity: { name: 'letter', plural: 'letters' },
			inherits: 'message',
			fields: { title: str },
			relationships: { author: { type: 'belongs_to', target: 'contact', foreign_key: 'author_id' } },
		},
		{
			entity: { name: 'stamp', plural: 'stamps' },
			fields: {},
			tenant_scoped: true,
			relationships: { message: { type: 'belongs_to', target: 'message', foreign_key: 'message_id', match: { kind: 'kind' } } },
		},
	],
	junctions: [],
} as unknown as DefinitionSet;

const ctx = publicRowsContext(SET);
const rows = new Map(derivePublicRows(ctx, buildRelationGraph(ctx)).map((e) => [e.name, e]));

describe('what an entity shows', () => {
	it('leaves out the vendor data and the tenant column codegen adds', () => {
		expect(rows.get('contact')!.columns).toEqual(['id', 'vaultId', 'name', 'externalId']);
	});

	it('leaves out a relation to an `api: false` entity, and keeps its key', () => {
		expect(rows.get('contact')!.relations.map(([, target]) => target)).not.toContain('vault');
	});

	it('leaves out an encrypted column of the closed entity itself', () => {
		expect(rows.get('vault')!.columns).toEqual(['id', 'label']);
	});

	it("reads a kind flat: its base's columns and relations with its own, and the custom fields", () => {
		const letter = rows.get('letter')!;
		expect(letter.columns).toEqual(expect.arrayContaining(['id', 'kind', 'title', 'authorId', 'fields']));
		expect(letter.columns).not.toContain('tenantId');
		expect(Object.fromEntries(letter.relations)).toMatchObject({ author: 'contact', message: 'message' });
	});

	it("leaves out a `match:` copy of a parent's column", () => {
		expect(rows.get('stamp')!.columns).toEqual(['id', 'messageId']);
	});
});

/** A person (`seen_through`) is `api: false`, and a row that points at them still says who it is (PEOPLE-1). */
describe('a person on a row', () => {
	const uuid = { type: 'uuid' };
	const to = (target: string, more: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...more });
	const purchase = {
		entity: { name: 'purchase', plural: 'purchases' },
		tenant_scoped: true,
		fields: { title: str },
		relationships: { paid_by: to('user', { foreign_key: 'paid_by_id', nullable: true }), vault: to('vault', { nullable: true }) },
	};
	const set = (user: object) =>
		({
			entities: [
				{
					entity: { name: 'user', plural: 'users' },
					api: false,
					shapes: { reference: ['display_name'] },
					fields: { email: str, display_name: str },
					relationships: { payments: { type: 'has_many', target: 'purchase', foreign_key: 'paid_by_id' } },
					...user,
				},
				{ entity: { name: 'member', plural: 'members' }, tenant_scoped: true, fields: {}, relationships: { user: to('user') } },
				{ entity: { name: 'vault', plural: 'vaults' }, api: false, tenant_scoped: true, fields: { label: str } },
				purchase,
				{
					entity: { name: 'line', plural: 'lines' },
					tenant_scoped: true,
					fields: { amount: { type: 'integer' }, extra_id: uuid },
					relationships: { purchase: { type: 'part_of', target: 'purchase', foreign_key: 'purchase_id', inverse: 'lines' }, eaten_by: to('user', { foreign_key: 'eaten_by_id' }) },
				},
			],
			junctions: [],
		}) as unknown as DefinitionSet;
	const derive = (user: object) => {
		const context = publicRowsContext(set(user));
		return derivePublicRows(context, buildRelationGraph(context));
	};
	const seen = derive({ seen_through: 'member' });
	const table = Object.fromEntries(
		seen.map((e) => [e.name, { columns: Object.fromEntries(e.columns.map((c) => [c, true as const])), relations: Object.fromEntries(e.relations) }]),
	);
	const ann = { id: 'u1', displayName: 'Ann', email: 'ann@example.com', payments: [{ id: 'p9' }] };
	const annShown = { id: 'u1', displayName: 'Ann' };

	it('is their reference and nothing else, however whole they were read, at any depth and in a list; `null` stays', () => {
		const row = { id: 'p1', title: 'Milk', paidBy: ann, vault: { id: 'v' }, lines: [{ id: 'l1', eatenBy: ann, purchase: { id: 'p1', paidBy: ann } }, { id: 'l2', eatenBy: null }] };
		const shown = { id: 'p1', title: 'Milk', paidBy: annShown, lines: [{ id: 'l1', eatenBy: annShown, purchase: { id: 'p1', paidBy: annShown } }, { id: 'l2', eatenBy: null }] };
		expect(publicRow(table, 'purchase', row) as unknown).toEqual(shown);
		expect(publicRow(table, 'purchase', [row, { id: 'p2', paidBy: null }]) as unknown).toEqual([shown, { id: 'p2', paidBy: null }]);
	});

	it('is not there without `seen_through`, and is an entity like any other with a way in', () => {
		const relations = (user: object) => Object.fromEntries(derive(user).find((e) => e.name === 'purchase')!.relations);
		expect(relations({})).toEqual({ lines: 'line' });
		expect(relations({ api: true })).toEqual({ lines: 'line', paidBy: 'user' });
	});

	it('prints the reference as a row of the table, with no function of its own', () => {
		const file = renderPublicRows(seen, '@shared/http/output');
		expect(file).toContain("\t'user.reference': {\n\t\tcolumns: { id: true, displayName: true },\n\t\trelations: {},");
		expect(file).toContain("paidBy: 'user.reference'");
		expect(file.match(/export function public\w+/g)).toEqual(['Line', 'Member', 'Purchase', 'User', 'Vault'].map((n) => `export function public${n}`));
	});
});
