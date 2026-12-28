/**
 * Relations emitter — graph construction unit tests (ADR-044, REL-1).
 *
 * The golden snapshot locks the whole emitted file; these lock the RULES, so a
 * regression names itself instead of showing up as a diff hunk.
 */

import { definePattern } from '../../../patterns/pattern-definition';
import { _unregisterLibraryPatternForTests, registerLibraryPattern } from '../../../patterns/registry';
import { describe, expect, it } from 'bun:test';

import {
	buildRelationGraph,
	entityScope,
	junctionIdentity,
} from '../../../emitters/relations/build-graph';
import {
	buildRelationsManifest,
	emptyRelationsManifest,
} from '../../../emitters/relations/emit-manifest';
import { hasUserAxis } from '../../../emitters/relations/scope';
import {
	RelationKeyCollisionError,
	RelationNamesColumnError,
	type EntityRegistryEntry,
	type RelationsEmitContext,
} from '../../../emitters/relations/types';
import {
	EntityDefinitionSchema,
	type EntityDefinition,
} from '../../../schema/entity-definition.schema';
import {
	JunctionDefinitionSchema,
	type JunctionDefinition,
} from '../../../schema/junction-definition.schema';

// ---------------------------------------------------------------------------
// Fixture builders — plain objects, no fs.
// ---------------------------------------------------------------------------

function registryEntry(name: string, plural: string): EntityRegistryEntry {
	return {
		name,
		plural,
		table: plural,
		className: name,
		classNamePlural: plural,
		camelName: name,
		pluralCamelName: plural,
		sync: null,
	};
}

/**
 * Build a definition through the REAL schema, so a fixture that the parser
 * would reject cannot quietly pass here — and so the defaults these tests
 * depend on (notably `required`/`nullable` ⇒ `false`) are the parser's, not a
 * hand-written approximation.
 */
function definition(
	name: string,
	plural: string,
	fields: Record<string, unknown> = {},
	relationships: Record<string, unknown> = {},
	extra: Record<string, unknown> = {},
): EntityDefinition {
	return EntityDefinitionSchema.parse({
		entity: { name, plural },
		fields,
		relationships,
		...extra,
	});
}

function context(
	entries: Array<{ entry: EntityRegistryEntry; def: EntityDefinition }>,
	junctions: JunctionDefinition[] = [],
): RelationsEmitContext {
	return {
		entities: entries.map((e) => e.entry),
		definitions: new Map(entries.map((e) => [e.entry.name, e.def])),
		junctions,
		tenancyColumn: 'tenant_id',
		tablePrefix: '',
	};
}

function junction(
	left: string,
	right: string,
	exposeOnParent: { left: boolean; right: boolean } = { left: true, right: true },
): JunctionDefinition {
	return JunctionDefinitionSchema.parse({
		pattern: 'Junction',
		between: [left, right],
		expose_on_parent: exposeOnParent,
	});
}

/** Find one edge by (table, key). */
function edge(ctx: RelationsEmitContext, table: string, key: string) {
	const found = buildRelationGraph(ctx)
		.tables.find((t) => t.table === table)
		?.edges.find((e) => e.key === key);
	if (!found) throw new Error(`no edge ${table}.${key}`);
	return found;
}

// ---------------------------------------------------------------------------

describe('buildRelationGraph — belongs_to', () => {
	const account = { entry: registryEntry('account', 'accounts'), def: definition('account', 'accounts') };

	const withFk = (fk: Record<string, unknown>, relExtra: Record<string, unknown> = {}) =>
		context([
			account,
			{
				entry: registryEntry('contact', 'contacts'),
				def: definition(
					'contact',
					'contacts',
					{ account_id: { type: 'uuid', ...fk } },
					{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id', ...relExtra } },
				),
			},
		]);

	it('puts the FK on the source table and the id on the target', () => {
		const e = edge(withFk({}), 'contacts', 'account');
		expect(e.cardinality).toBe('one');
		expect(e.from).toEqual({ table: 'contacts', column: 'accountId' });
		expect(e.to).toEqual({ table: 'accounts', column: 'id' });
	});

	it('a required FK column is not optional', () => {
		expect(edge(withFk({ required: true }), 'contacts', 'account').optional).toBe(false);
	});

	it('a written `required: false` on the FK is refused, pointing at `nullable: true` (#850)', () => {
		expect(() => withFk({ required: false })).toThrow(/'nullable: true'/);
	});

	it('an FK field declared without `nullable:` is NOT NULL, so not optional (#850)', () => {
		expect(edge(withFk({ index: true }), 'contacts', 'account').optional).toBe(false);
	});

	it('an explicitly nullable FK column is optional', () => {
		expect(edge(withFk({ nullable: true }), 'contacts', 'account').optional).toBe(true);
	});

	it('the schema forbids required + nullable, so the two can never disagree', () => {
		expect(() => withFk({ required: true, nullable: true })).toThrow(
			/cannot both be set/,
		);
	});

	it('a NOT NULL FK column with a default is not optional (#613)', () => {
		const fk = { required: false, nullable: false, default: '00000000-0000-0000-0000-000000000000' };
		expect(edge(withFk(fk), 'contacts', 'account').optional).toBe(false);
	});

	it('the schema forbids a NOT NULL FK column that is optional on create with no default', () => {
		expect(() => withFk({ nullable: false })).toThrow(/needs a 'default:'/);
	});

	it('an explicit relationship `nullable:` beats the field declaration', () => {
		expect(
			edge(withFk({ required: true }, { nullable: true }), 'contacts', 'account').optional,
		).toBe(true);
		expect(
			edge(withFk({ nullable: true }, { nullable: false }), 'contacts', 'account').optional,
		).toBe(false);
	});

	describe('a NOT NULL FK onto a target whose hop scope can drop it (#850)', () => {
		const onto = (targetExtra: Record<string, unknown>, sourceExtra: Record<string, unknown> = {}) =>
			context([
				{
					entry: registryEntry('account', 'accounts'),
					def: definition('account', 'accounts', {}, {}, targetExtra),
				},
				{
					entry: registryEntry('contact', 'contacts'),
					def: definition(
						'contact',
						'contacts',
						{ account_id: { type: 'uuid', required: true } },
						{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
						sourceExtra,
					),
				},
			]);

		it('is optional when the target soft-deletes — the include is null for a deleted row', () => {
			expect(edge(onto({ behaviors: ['soft_delete'] }), 'contacts', 'account').optional).toBe(true);
		});

		it('is optional when the target is user-tracked — another user’s row is filtered', () => {
			expect(edge(onto({ behaviors: ['user_tracking'] }), 'contacts', 'account').optional).toBe(
				true,
			);
		});

		it('stays required when source and target are both tenant-scoped (a cross-tenant FK is a data error)', () => {
			expect(
				edge(onto({ tenant_scoped: true }, { tenant_scoped: true }), 'contacts', 'account').optional,
			).toBe(false);
		});

		it('is optional when only the target is tenant-scoped — an unscoped source reads every tenant', () => {
			expect(edge(onto({ tenant_scoped: true }), 'contacts', 'account').optional).toBe(true);
		});
	});

	// LINK-1: the link's own scope requires both its ends to be in scope, so a link that was read has both.
	describe('a junction’s own edge to an endpoint is never null (#850, LINK-1)', () => {
		const endpoints = (contactExtra: Record<string, unknown>) =>
			context(
				[
					{ entry: registryEntry('opportunity', 'opportunities'), def: definition('opportunity', 'opportunities') },
					{
						entry: registryEntry('contact', 'contacts'),
						def: definition('contact', 'contacts', {}, {}, contactExtra),
					},
				],
				[junction('opportunity', 'contact')],
			);

		it('onto an unscoped endpoint', () => {
			expect(edge(endpoints({}), 'opportunityContacts', 'contact').optional).toBe(false);
		});

		it('onto a soft-deleting endpoint', () => {
			expect(
				edge(endpoints({ behaviors: ['soft_delete'] }), 'opportunityContacts', 'contact').optional,
			).toBe(false);
		});

		it('onto a tenant-scoped endpoint', () => {
			expect(edge(endpoints({ tenant_scoped: true }), 'opportunityContacts', 'contact').optional).toBe(
				false,
			);
		});
	});

	it('an undeclared FK column is NOT NULL, so not optional (#850)', () => {
		const ctx = context([
			account,
			{
				entry: registryEntry('contact', 'contacts'),
				def: definition(
					'contact',
					'contacts',
					{},
					{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
				),
			},
		]);
		expect(edge(ctx, 'contacts', 'account').optional).toBe(false);
	});
});

describe('buildRelationGraph — has_many / has_one', () => {
	const ctx = context([
		{
			entry: registryEntry('account', 'accounts'),
			def: definition(
				'account',
				'accounts',
				{},
				{
					contacts: { type: 'has_many', target: 'contact', foreign_key: 'account_id' },
					main_contact: { type: 'has_one', target: 'contact', foreign_key: 'primary_account_id' },
				},
			),
		},
		{ entry: registryEntry('contact', 'contacts'), def: definition('contact', 'contacts') },
	]);

	it('has_many joins this id to the FK on the TARGET table', () => {
		const e = edge(ctx, 'accounts', 'contacts');
		expect(e.cardinality).toBe('many');
		expect(e.from).toEqual({ table: 'accounts', column: 'id' });
		expect(e.to).toEqual({ table: 'contacts', column: 'accountId' });
		expect(e.optional).toBeUndefined();
	});

	it('has_one is the same join with one() and is always optional', () => {
		const e = edge(ctx, 'accounts', 'mainContact');
		expect(e.cardinality).toBe('one');
		expect(e.to).toEqual({ table: 'contacts', column: 'primaryAccountId' });
		expect(e.optional).toBe(true);
	});

	it('camelCases the YAML relationship name into the relation key', () => {
		expect(edge(ctx, 'accounts', 'mainContact').key).toBe('mainContact');
	});
});

describe('buildRelationGraph — naming comes from the registry', () => {
	it('uses the target entity’s declared plural, never a re-pluralization', () => {
		const ctx = context([
			{
				entry: registryEntry('contact', 'contacts'),
				def: definition(
					'contact',
					'contacts',
					{},
					{ people: { type: 'has_many', target: 'person', foreign_key: 'contact_id' } },
				),
			},
			// `pluralize('person')` is "people"; the YAML says "persons".
			{ entry: registryEntry('person', 'persons'), def: definition('person', 'persons') },
		]);
		expect(edge(ctx, 'contacts', 'people').targetTable).toBe('persons');
	});

	it('skips (with a warning) a relationship whose target has no YAML', () => {
		const ctx = context([
			{
				entry: registryEntry('contact', 'contacts'),
				def: definition(
					'contact',
					'contacts',
					{},
					{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
				),
			},
		]);
		const graph = buildRelationGraph(ctx);
		expect(graph.tables).toEqual([]);
		expect(graph.warnings).toHaveLength(1);
		expect(graph.warnings[0]).toContain("target entity 'account'");
	});
});

describe('buildRelationGraph — transitive (`through`) relationships', () => {
	// `foreign_key` on a transitive relationship names a column at the FAR end
	// of the path. A direct `accounts.id → updates.opportunity_id` edge would
	// join an account id against an opportunity FK — wrong rows, silently.
	const ctx = context([
		{
			entry: registryEntry('account', 'accounts'),
			def: definition(
				'account',
				'accounts',
				{},
				{
					owned_opportunities: {
						type: 'has_many',
						target: 'opportunity',
						foreign_key: 'account_id',
					},
					opportunity_updates: {
						type: 'has_many',
						target: 'update',
						foreign_key: 'opportunity_id',
						through: 'owned_opportunities.updates',
					},
				},
			),
		},
		{ entry: registryEntry('opportunity', 'opportunities'), def: definition('opportunity', 'opportunities') },
		{ entry: registryEntry('update', 'updates'), def: definition('update', 'updates') },
	]);
	const graph = buildRelationGraph(ctx);

	it('emits no edge for the transitive relationship', () => {
		const keys = graph.tables.flatMap((t) => t.edges.map((e) => `${t.table}.${e.key}`));
		expect(keys).not.toContain('accounts.opportunityUpdates');
		expect(graph.tables.flatMap((t) => t.edges).some((e) => e.targetTable === 'updates')).toBe(false);
	});

	it('still emits the direct relationship beside it', () => {
		expect(edge(ctx, 'accounts', 'ownedOpportunities').to).toEqual({
			table: 'opportunities',
			column: 'accountId',
		});
	});

	it('warns, naming the relationship and its path', () => {
		expect(graph.warnings).toHaveLength(1);
		expect(graph.warnings[0]).toContain('account.relationships.opportunity_updates');
		expect(graph.warnings[0]).toContain("through 'owned_opportunities.updates'");
	});
});

describe('buildRelationGraph — junctions', () => {
	const ctx = context(
		[
			{ entry: registryEntry('opportunity', 'opportunities'), def: definition('opportunity', 'opportunities') },
			{ entry: registryEntry('contact', 'contacts'), def: definition('contact', 'contacts') },
		],
		[junction('opportunity', 'contact')],
	);

	it('derives the junction table identity exactly as the junction template does', () => {
		expect(junctionIdentity(junction('opportunity', 'contact'))).toEqual({
			name: 'opportunity_contact',
			plural: 'opportunity_contacts',
			tableVar: 'opportunityContacts',
		});
	});

	it('emits a .through() hop on each parent', () => {
		const left = edge(ctx, 'opportunities', 'contacts');
		expect(left.cardinality).toBe('many');
		expect(left.from.through).toEqual({ table: 'opportunityContacts', column: 'opportunityId' });
		expect(left.to.through).toEqual({ table: 'opportunityContacts', column: 'contactId' });

		const right = edge(ctx, 'contacts', 'opportunities');
		expect(right.from.through).toEqual({ table: 'opportunityContacts', column: 'contactId' });
		expect(right.to.through).toEqual({ table: 'opportunityContacts', column: 'opportunityId' });
	});

	it('emits the row-level edge to the junction table itself', () => {
		const e = edge(ctx, 'opportunities', 'opportunityContacts');
		expect(e.targetTable).toBe('opportunityContacts');
		expect(e.to).toEqual({ table: 'opportunityContacts', column: 'opportunityId' });
	});

	it('emits the junction’s own two belongs_to edges', () => {
		expect(edge(ctx, 'opportunityContacts', 'opportunity').optional).toBe(false);
		expect(edge(ctx, 'opportunityContacts', 'contact').to).toEqual({
			table: 'contacts',
			column: 'id',
		});
	});

	it('ignores expose_on_parent — that is a service knob, not a graph knob', () => {
		// CGP-60's `expose_on_parent` suppresses the parent SERVICE's fan-out
		// methods. The graph is what a traversal is allowed to walk, and every
		// declared relationship is navigable internally by default (PLAN §5A.6);
		// HTTP exposure is REL-2's separate allowlist.
		const closed = context(
			[
				{ entry: registryEntry('opportunity', 'opportunities'), def: definition('opportunity', 'opportunities') },
				{ entry: registryEntry('contact', 'contacts'), def: definition('contact', 'contacts') },
			],
			[junction('opportunity', 'contact', { left: false, right: false })],
		);
		expect(edge(closed, 'opportunities', 'contacts').from.through).toEqual({
			table: 'opportunityContacts',
			column: 'opportunityId',
		});
		expect(edge(closed, 'contacts', 'opportunities').cardinality).toBe('many');
	});

	it('skips (with a warning) a junction whose endpoint has no YAML', () => {
		const partial = context(
			[{ entry: registryEntry('opportunity', 'opportunities'), def: definition('opportunity', 'opportunities') }],
			[junction('opportunity', 'contact')],
		);
		const graph = buildRelationGraph(partial);
		expect(graph.tables).toEqual([]);
		expect(graph.warnings[0]).toContain("'contact'");
	});
});

describe('buildRelationGraph — roles (CAP-2)', () => {
	const roles = {
		host: { target: 'contact', cardinality: 'one', column: 'host_contact_id' },
		about: { target: 'account', cardinality: 'one', nullable: true },
		attendees: { target: 'contact', cardinality: 'many', via: 'meeting_contact' },
	};
	const ctx = context(
		[
			{ entry: registryEntry('meeting', 'meetings'), def: definition('meeting', 'meetings', {}, {}, { roles }) },
			{
				entry: registryEntry('contact', 'contacts'),
				def: definition('contact', 'contacts', {}, {}, { behaviors: ['soft_delete'] }),
			},
			{ entry: registryEntry('account', 'accounts'), def: definition('account', 'accounts') },
		],
		[junction('meeting', 'contact')],
	);

	it('a to-one role is the belongs_to edge onto the actor, keyed by the role', () => {
		expect(edge(ctx, 'meetings', 'host')).toMatchObject({
			cardinality: 'one',
			targetTable: 'contacts',
			from: { table: 'meetings', column: 'hostContactId' },
			to: { table: 'contacts', column: 'id' },
			origin: 'meeting.roles.host',
		});
	});

	it("its key column is the role's default (<role>_<target>_id), and its optional is belongs_to's rule", () => {
		expect(edge(ctx, 'meetings', 'about')).toMatchObject({ from: { column: 'aboutAccountId' }, optional: true });
		// NOT NULL key, but the actor's scope (soft delete) can drop the row: optional, as for a declared belongs_to.
		expect(edge(ctx, 'meetings', 'host').optional).toBe(true);
	});

	it("every role hop carries the actor's scope", () => {
		expect(edge(ctx, 'meetings', 'host').targetScope).toEqual(edge(ctx, 'meetings', 'contacts').targetScope);
		expect(edge(ctx, 'meetings', 'host').targetScope).not.toBeNull();
		expect(edge(ctx, 'meetings', 'attendees').targetScope).toEqual(edge(ctx, 'meetings', 'host').targetScope);
	});

	it("a many role is its junction's hop, keyed by the role, beside the junction's own edge", () => {
		const attendees = edge(ctx, 'meetings', 'attendees');
		const { key: _k, origin: _o, ...hop } = edge(ctx, 'meetings', 'contacts');
		expect(attendees).toEqual({ ...hop, key: 'attendees', origin: 'meeting.roles.attendees' });
	});

	it('renders into the manifest as the edges it is', () => {
		const out = buildRelationsManifest(buildRelationGraph(ctx));
		expect(out).toContain(
			"\t\thost: r.one.contacts({ from: r.meetings.hostContactId, to: r.contacts.id, optional: true, where: { RAW: (t) => hopScope(t, CONTACTS_SCOPE, 'meetings.host') } }),",
		);
		expect(out).toContain('\t\tabout: r.one.accounts({ from: r.meetings.aboutAccountId, to: r.accounts.id, optional: true }),');
		expect(out).toContain(
			"\t\tattendees: r.many.contacts({ from: r.meetings.id.through(r.meetingContacts.meetingId), to: r.contacts.id.through(r.meetingContacts.contactId), where: { RAW: (t) => hopScope(t, CONTACTS_SCOPE, 'meetings.attendees') } }),",
		);
	});

	it('a many role whose junction has no YAML is skipped with a warning', () => {
		const noJunction = { ...ctx, junctions: [] };
		const graph = buildRelationGraph(noJunction);
		expect(graph.tables.find((t) => t.table === 'meetings')?.edges.map((e) => e.key)).toEqual(['about', 'host']);
		expect(graph.warnings).toContain("meeting.roles.attendees: junction 'meeting_contact' has no YAML in the junction set — relation skipped");
	});

	it("a many role named like the junction's own edge is a collision, naming both", () => {
		const clash = context(
			[
				{
					entry: registryEntry('meeting', 'meetings'),
					def: definition('meeting', 'meetings', {}, {}, { roles: { contacts: { target: 'contact', cardinality: 'many', via: 'meeting_contact' } } }),
				},
				{ entry: registryEntry('contact', 'contacts'), def: definition('contact', 'contacts') },
			],
			[junction('meeting', 'contact')],
		);
		expect(() => buildRelationGraph(clash)).toThrow(/meeting\.roles\.contacts[\s\S]*junction meeting_contact|junction meeting_contact[\s\S]*meeting\.roles\.contacts/);
	});
});

describe('buildRelationGraph — collisions fail loudly', () => {
	it('throws when a declared relationship and a junction claim one key', () => {
		const ctx = context(
			[
				{
					entry: registryEntry('opportunity', 'opportunities'),
					def: definition(
						'opportunity',
						'opportunities',
						{},
						// Same key the junction derives for the many-to-many hop.
						{ contacts: { type: 'has_many', target: 'contact', foreign_key: 'opportunity_id' } },
					),
				},
				{ entry: registryEntry('contact', 'contacts'), def: definition('contact', 'contacts') },
			],
			[junction('opportunity', 'contact')],
		);
		expect(() => buildRelationGraph(ctx)).toThrow(RelationKeyCollisionError);
		try {
			buildRelationGraph(ctx);
		} catch (err) {
			// Both contributors are named, so the author knows what to rename.
			expect((err as Error).message).toContain('opportunity.relationships.contacts');
			expect((err as Error).message).toContain('junction opportunity_contact');
		}
	});
});

describe('buildRelationGraph — no relation has the name of a column', () => {
	const entity = (name: string, plural: string, ...rest: [Record<string, unknown>?, Record<string, unknown>?, Record<string, unknown>?]) => ({
		entry: registryEntry(name, plural),
		def: definition(name, plural, ...rest),
	});
	const TEXT = { type: 'string' };
	const account = entity('account', 'accounts');
	const link = (fields: Record<string, unknown>) =>
		JunctionDefinitionSchema.parse({ pattern: 'Junction', between: ['note', 'account'], fields });
	const refused = (ctx: RelationsEmitContext): string => {
		try {
			buildRelationGraph(ctx);
		} catch (err) {
			if (err instanceof RelationNamesColumnError) return err.message;
			throw err;
		}
		return '';
	};

	it("a link's field named like one of its ends, and the link's own columns", () => {
		const ends = [entity('note', 'notes'), account];
		expect(refused(context(ends, [link({ note: TEXT })]))).toStartWith(
			"'note' on table 'noteAccounts' would be both the column 'note' and the relation from junction note_account.",
		);
		expect(refused(context(ends, [link({ remark: TEXT })]))).toBe('');
		// An end called like a column every link has.
		const confidences = JunctionDefinitionSchema.parse({ pattern: 'Junction', between: ['confidence', 'account'] });
		expect(refused(context([entity('confidence', 'confidences'), account], [confidences]))).toContain("the column 'confidence'");
	});

	it("an entity's field named like its relationship, in any spelling", () => {
		const reference = { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } };
		expect(refused(context([entity('note', 'notes', { account: TEXT }, reference), account]))).toContain('note.relationships.account');
		const main = { main_account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } };
		expect(refused(context([entity('note', 'notes', { mainAccount: TEXT }, main), account]))).toContain("the column 'mainAccount'");
		expect(refused(context([entity('note', 'notes', { title: TEXT }, reference), account]))).toBe('');
	});

	it("a field named like the rows a link brings, and a column codegen adds", () => {
		expect(refused(context([entity('note', 'notes', { accounts: TEXT }), account], [link({})]))).toContain("the column 'accounts' and the relation from junction");
		const created = { created_at: { type: 'has_many', target: 'account', foreign_key: 'note_id' } };
		expect(refused(context([entity('note', 'notes', {}, created, { behaviors: ['timestamps'] }), account]))).toContain("the column 'created_at'");
	});
});

describe('buildRelationGraph — determinism', () => {
	it('sorts tables by identifier and relations by key', () => {
		const ctx = context([
			{
				entry: registryEntry('zeta', 'zetas'),
				def: definition(
					'zeta',
					'zetas',
					{},
					{
						beta: { type: 'belongs_to', target: 'alpha', foreign_key: 'b_id' },
						alpha: { type: 'belongs_to', target: 'alpha', foreign_key: 'a_id' },
					},
				),
			},
			{ entry: registryEntry('alpha', 'alphas'), def: definition('alpha', 'alphas') },
		]);
		const graph = buildRelationGraph(ctx);
		expect(graph.tables.map((t) => t.table)).toEqual(['zetas']);
		expect(graph.tables[0]!.edges.map((e) => e.key)).toEqual(['alpha', 'beta']);
	});
});

describe('manifest rendering', () => {
	it('emits an empty manifest a zero-entity project can still compile against', () => {
		const empty = emptyRelationsManifest();
		expect(empty).toContain("import * as schema from './entities-schema';");
		expect(empty).toContain('export const relations = defineRelations(schema, () => ({}));');
		expect(empty).toBe(buildRelationsManifest({ tables: [], warnings: [], tableScopes: [], references: [], versionTrees: [], cascades: [] }));
		// SCOPES / inScope exist on every project; an empty one imports nothing from
		// the runtime (`project init` writes it before any runtime alias resolves).
		expect(empty).not.toContain('scope-filters');
		expect(empty).toContain('export const SCOPES = {} as const;');
		expect(empty).toContain('export const inScope = {};');
		expect(empty).toContain('export const CASCADES = {} as const;');
	});

	it('emits CASCADES by table export and column prop: where a hard delete meets a family child (FAM-1)', () => {
		const kind = { kind: { type: 'enum', choices: ['photo', 'text'], required: true } };
		const partOfRoll = { roll: { type: 'part_of', target: 'photo_roll', foreign_key: 'photo_roll_id', inverse: 'photos' } };
		const partOfShelf = { shelf: { type: 'part_of', target: 'shelf', foreign_key: 'shelf_id', inverse: 'rolls' } };
		const out = buildRelationsManifest(
			buildRelationGraph(
				context([
					{ entry: registryEntry('album_item', 'album_items'), def: definition('album_item', 'album_items', kind, {}, { discriminator: 'kind' }) },
					{ entry: registryEntry('shelf', 'shelves'), def: definition('shelf', 'shelves') },
					{ entry: registryEntry('photo_roll', 'photo_rolls'), def: definition('photo_roll', 'photo_rolls', {}, partOfShelf) },
					{ entry: registryEntry('photo', 'photos'), def: definition('photo', 'photos', {}, partOfRoll, { inherits: 'album_item' }) },
				]),
			),
		);
		expect(out).toContain(
			'export const CASCADES = {\n' +
				"\tphoto_rolls: [{ to: 'photos', key: 'photoRollId', base: 'album_items' }],\n" +
				"\tshelves: [{ to: 'photo_rolls', key: 'shelfId' }],\n" +
				'} as const;\n',
		);
	});

	it('emits SCOPES and inScope on a project that scopes nothing (READ-1 §5.1)', () => {
		// The client is wrapped with `SCOPES` from the first day, so a read is scoped
		// the day its entity becomes scoped — the map is never absent.
		const out = buildRelationsManifest({
			tables: [],
			warnings: [],
			tableScopes: [{ table: 'notes', scope: null }],
			references: [],
			versionTrees: [],
			cascades: [],
		});
		expect(out).toContain(
			"import { scopeSql, tableScope, UNSCOPED, type ScopeConfig } from '@shared/base-classes/scope-filters';",
		);
		expect(out).toContain('\tnotes: tableScope(schema.notes, UNSCOPED),');
		expect(out).toContain('\tnotes: scopeSql(SCOPES.notes),');
		expect(out).not.toContain('hopScope');
	});

	it('carries the @generated banner', () => {
		expect(emptyRelationsManifest()).toStartWith('// @generated by @pattern-stack/codegen');
	});
});

// ---------------------------------------------------------------------------
// REL-2 (#587) — the per-hop scope predicate
// ---------------------------------------------------------------------------

describe('entityScope', () => {
	it('folds in PATTERN-implied behaviors, as the repository does (READ-1 review #9)', () => {
		// A pattern implying soft_delete makes the repository filter deleted rows
		// (entity-locals folds resolveImpliedBehaviors). The hops, SCOPES and
		// inScope must agree — one declaration, one posture (charter I1).
		registerLibraryPattern(
			definePattern({
				name: 'ReadOneSoftDeleting',
				extends: ['Base'],
				repositoryClass: 'BaseRepository',
				serviceClass: 'BaseService',
				repositoryImport: '@shared/base-classes/base-repository',
				serviceImport: '@shared/base-classes/base-service',
				repositoryInheritedMethods: ['findById'],
				serviceInheritedMethods: ['findById'],
				impliedBehaviors: ['soft_delete'],
				description: 'test-only: implies soft_delete',
			}),
		);
		try {
			const def = definition('a', 'as');
			def.entity.pattern = 'ReadOneSoftDeleting';
			expect(entityScope(def, 'tenant_id', null)).toEqual({
				tenantScoped: false,
				softDelete: true,
				userTracking: false,
			});
		} finally {
			// The registry is process-wide: leave it as the test found it.
			_unregisterLibraryPatternForTests('ReadOneSoftDeleting');
		}
	});

	it('is null when nothing is declared — the manifest maps it to UNSCOPED', () => {
		expect(entityScope(definition('a', 'as'), 'tenant_id', null)).toBeNull();
		expect(
			entityScope(definition('a', 'as', {}, {}, { behaviors: ['timestamps'] }), 'tenant_id', null),
		).toBeNull();
	});

	it('reads the soft_delete / user_tracking behaviors and the tenant_scoped flag', () => {
		expect(
			entityScope(
				definition('a', 'as', {}, {}, { behaviors: ['timestamps', 'soft_delete'] }),
				'tenant_id',
				null,
			),
		).toEqual({
			tenantScoped: false,
			softDelete: true,
			userTracking: false,
		});
		expect(
			entityScope(definition('a', 'as', {}, {}, { behaviors: ['user_tracking'] }), 'tenant_id', null),
		).toEqual({
			tenantScoped: false,
			softDelete: false,
			userTracking: true,
		});
	});

	it('accepts the object form of a behavior declaration', () => {
		expect(
			entityScope(
				definition('a', 'as', {}, {}, { behaviors: [{ name: 'soft_delete' }] }),
				'tenant_id',
				null,
			)?.softDelete,
		).toBe(true);
	});
});

describe('hasUserAxis — whether a row can be somebody else\'s (USER-1)', () => {
	const none = { tenantScoped: false, softDelete: false, userTracking: false };
	const user = { ...none, userTracking: true };
	it('is true for the entity\'s own user column, or a followed row\'s, however far up', () => {
		const part = { ...none, ownerScope: { table: 'orders', key: 'orderId', scope: user } };
		for (const scope of [
			user,
			part,
			{ ...none, baseScope: { table: 'bases', scope: user } },
			{ ...none, baseScope: { table: 'bases', scope: part } },
			{ ...none, ends: [{ table: 'contacts', key: 'contactId', scope: user }] },
		]) {
			expect(hasUserAxis(scope)).toBe(true);
		}
	});
	it('is false for a tenant or a soft delete, and for no scope', () => {
		const deleted = { ...none, softDelete: true };
		expect(hasUserAxis(null)).toBe(false);
		expect(hasUserAxis({ ...deleted, tenantScoped: true, tenantColumn: 'tenantId' })).toBe(false);
		expect(hasUserAxis({ ...none, ownerScope: { table: 'orders', key: 'orderId', scope: deleted } })).toBe(false);
	});
});

describe('every edge carries its TARGET\'s scope', () => {
	it('because `relationToSQL` applies a relation\'s where to the target table', () => {
		const ctx = context([
			{
				entry: registryEntry('account', 'accounts'),
				def: definition(
					'account',
					'accounts',
					{ contact_id: { type: 'uuid' } },
					{ contacts: { type: 'has_many', target: 'contact', foreign_key: 'account_id' } },
					{ behaviors: ['soft_delete'] },
				),
			},
			{
				entry: registryEntry('contact', 'contacts'),
				def: definition(
					'contact',
					'contacts',
					{ account_id: { type: 'uuid', required: true } },
					{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
					{ tenant_scoped: true },
				),
			},
		]);
		const graph = buildRelationGraph(ctx);
		const byTable = new Map(graph.tables.map((t) => [t.table, t.edges]));

		// accounts.contacts targets CONTACTS, which is tenant-scoped.
		expect(byTable.get('accounts')?.[0]?.targetScope).toEqual({
			tenantScoped: true,
			tenantColumn: 'tenantId',
			softDelete: false,
			userTracking: false,
		});
		// contacts.account targets ACCOUNTS, which declares soft_delete.
		expect(byTable.get('contacts')?.[0]?.targetScope).toEqual({
			tenantScoped: false,
			softDelete: true,
			userTracking: false,
		});
	});

});

// LINK-1 — a link is in scope exactly when both its ends are. A link declares nothing: its scope is derived from the
// two entities `between:` names.
describe('buildRelationGraph — a link follows both its ends (LINK-1)', () => {
	const off = { tenantScoped: false, softDelete: false, userTracking: false };
	const tenant = { tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: false };
	const softDelete = { ...off, softDelete: true };
	const entity = (name: string, plural: string, relationships: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
		entry: registryEntry(name, plural),
		def: definition(name, plural, {}, relationships, extra),
	});
	const linkScope = (ctx: RelationsEmitContext, table: string) =>
		buildRelationGraph(ctx).tableScopes.find((e) => e.table === table)?.scope;

	it('its scope lists each end in `between:` order: the table, the link key, and the whole scope with its tenant', () => {
		const ctx = context(
			[
				entity('opportunity', 'opportunities', {}, { tenant_scoped: true }),
				entity('contact', 'contacts', {}, { behaviors: ['soft_delete'] }),
			],
			[junction('opportunity', 'contact')],
		);
		const scope = {
			...off,
			ends: [
				{ table: 'opportunities', key: 'opportunityId', scope: tenant },
				{ table: 'contacts', key: 'contactId', scope: softDelete },
			],
		};
		expect(linkScope(ctx, 'opportunityContacts')).toEqual(scope as never);
		// The hop into the link rows carries it, from either end.
		expect(edge(ctx, 'opportunities', 'opportunityContacts').targetScope).toEqual(scope as never);
		expect(edge(ctx, 'contacts', 'opportunityContacts').targetScope).toEqual(scope as never);
		// And its own edges keep their ends' scope.
		expect(edge(ctx, 'opportunityContacts', 'opportunity').targetScope).toEqual(tenant as never);
	});

	it('an end that can drop no row is left out, and a link between two such ends has no scope', () => {
		const oneGlobal = context(
			[entity('opportunity', 'opportunities'), entity('contact', 'contacts', {}, { tenant_scoped: true })],
			[junction('opportunity', 'contact')],
		);
		expect(linkScope(oneGlobal, 'opportunityContacts')?.ends).toEqual([
			{ table: 'contacts', key: 'contactId', scope: tenant },
		] as never);

		const bothGlobal = context(
			[entity('opportunity', 'opportunities'), entity('contact', 'contacts')],
			[junction('opportunity', 'contact')],
		);
		// Listed, and as null: an absent table must never read as "unscoped" (READ-1 §5.1).
		expect(linkScope(bothGlobal, 'opportunityContacts')).toBeNull();
		expect(edge(bothGlobal, 'opportunities', 'opportunityContacts').targetScope).toBeNull();
	});

	it("its constant is declared after its ends', though its own name sorts first", () => {
		const ctx = context(
			[entity('account', 'accounts'), entity('work_site', 'work_sites', {}, { tenant_scoped: true })],
			[junction('account', 'work_site')],
		);
		const manifest = buildRelationsManifest(buildRelationGraph(ctx));
		// It names WORK_SITES_SCOPE, and a `const` read above its declaration throws when the module loads.
		const constants = [...manifest.matchAll(/^export const (\w+_SCOPE) =/gm)].map((m) => m[1]);
		expect(constants).toEqual(['WORK_SITES_SCOPE', 'ACCOUNT_WORK_SITES_SCOPE']);
	});

	it('an end that is a part, or a family child, brings the row it follows', () => {
		const order = entity('order', 'orders', {}, { behaviors: ['soft_delete'] });
		const line = entity('order_line', 'order_lines', {
			order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' },
		});
		const device = {
			entry: registryEntry('device', 'devices'),
			def: definition('device', 'devices', { kind: { type: 'enum', choices: ['lamp', 'plug'], required: true } }, {}, {
				discriminator: 'kind',
				behaviors: ['soft_delete'],
			}),
		};
		const lamp = entity('lamp', 'lamps', {}, { inherits: 'device' });
		const ctx = context([order, line, device, lamp], [junction('order_line', 'lamp')]);
		expect(linkScope(ctx, 'orderLineLamps')?.ends).toEqual([
			{
				table: 'order_lines',
				key: 'orderLineId',
				scope: { ...off, ownerScope: { table: 'orders', key: 'orderId', scope: softDelete } },
			},
			{ table: 'lamps', key: 'lampId', scope: { ...off, baseScope: { table: 'devices', scope: softDelete } } },
		] as never);
	});
});

// #791 — the manifest's scope constant names the tenant column, so a REL-2 hop
// into an entity scoped on another column filters on THAT column.
describe('the tenant column travels with the scope (#791)', () => {
	const entries = () => [
		{
			entry: registryEntry('account', 'accounts'),
			def: definition(
				'account',
				'accounts',
				{ organization_id: { type: 'uuid', required: true } },
				{ contacts: { type: 'has_many', target: 'contact', foreign_key: 'account_id' } },
				{ tenant_scoped: true },
			),
		},
		{
			entry: registryEntry('contact', 'contacts'),
			def: definition(
				'contact',
				'contacts',
				{ account_id: { type: 'uuid', required: true } },
				{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
				{ tenant_scoped: { column: 'team_id' } },
			),
		},
	];

	it('entityScope always carries tenantColumn on a scoped entity', () => {
		const [account, contact] = entries();
		expect(entityScope(account!.def, 'tenant_id', null)).toEqual({
			tenantScoped: true,
			tenantColumn: 'tenantId',
			softDelete: false,
			userTracking: false,
		});
		expect(entityScope(account!.def, 'organization_id', null)?.tenantColumn).toBe('organizationId');
		// The entity's own column wins over the project default.
		expect(entityScope(contact!.def, 'organization_id', null)?.tenantColumn).toBe('teamId');
	});

	it('the manifest constants render it, from the project default and the override', () => {
		const out = buildRelationsManifest(
			buildRelationGraph({ ...context(entries()), tenancyColumn: 'organization_id' }),
		);
		expect(out).toContain(
			"const ACCOUNTS_SCOPE = tableScope(schema.accounts, { tenantScoped: true, tenantColumn: 'organizationId', softDelete: false, userTracking: false });",
		);
		expect(out).toContain(
			"const CONTACTS_SCOPE = tableScope(schema.contacts, { tenantScoped: true, tenantColumn: 'teamId', softDelete: false, userTracking: false });",
		);
	});

	it('a default project renders tenantColumn too — it is never omitted', () => {
		const out = buildRelationsManifest(buildRelationGraph(context(entries())));
		expect(out).toContain(
			"const ACCOUNTS_SCOPE = tableScope(schema.accounts, { tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: false });",
		);
	});
});

describe('buildRelationGraph — part_of (PART-1, ADR-048 §2)', () => {
	const order = { entry: registryEntry('order', 'orders'), def: definition('order', 'orders') };
	const line = {
		entry: registryEntry('order_line', 'order_lines'),
		def: definition('order_line', 'order_lines', {}, {
			order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'line_items' },
		}),
	};
	const ctx = context([order, line]);

	it('emits the part → owner edge: to-one, required', () => {
		const e = edge(ctx, 'order_lines', 'order');
		expect(e.cardinality).toBe('one');
		expect(e.optional).toBe(false);
		expect(e.from).toEqual({ table: 'order_lines', column: 'orderId' });
		expect(e.to).toEqual({ table: 'orders', column: 'id' });
	});

	it("emits the owner → parts edge keyed by inverse, though the owner's YAML never names it", () => {
		const e = edge(ctx, 'orders', 'lineItems');
		expect(e.cardinality).toBe('many');
		expect(e.from).toEqual({ table: 'orders', column: 'id' });
		expect(e.to).toEqual({ table: 'order_lines', column: 'orderId' });
		// One relation, two edges, one origin (as `inherits:`).
		expect(e.origin).toBe('order_line.relationships.order');
	});

	it("refuses an inverse that collides with an owner's own relation key", () => {
		const clashing = {
			entry: order.entry,
			def: definition('order', 'orders', { parent_id: { type: 'uuid', required: true } }, {
				line_items: { type: 'belongs_to', target: 'order', foreign_key: 'parent_id' },
			}),
		};
		expect(() => buildRelationGraph(context([clashing, line]))).toThrow(
			"relation key collision on table 'orders': 'lineItems' is declared by order.relationships.line_items and by order_line.relationships.order",
		);
	});
});

describe('buildRelationGraph — a part follows its owner (PART-2)', () => {
	const order = {
		entry: registryEntry('order', 'orders'),
		def: definition('order', 'orders', {}, {}, { behaviors: ['soft_delete'] }),
	};
	const line = {
		entry: registryEntry('order_line', 'order_lines'),
		def: definition('order_line', 'order_lines', {}, {
			order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' },
		}),
	};
	const note = {
		entry: registryEntry('line_note', 'line_notes'),
		def: definition('line_note', 'line_notes', {}, {
			line: { type: 'part_of', target: 'order_line', foreign_key: 'order_line_id', inverse: 'notes' },
		}),
	};
	// Another entity refers to a line: its hop can drop the line once the line's order is soft-deleted.
	const ticket = {
		entry: registryEntry('ticket', 'tickets'),
		def: definition('ticket', 'tickets', { order_line_id: { type: 'uuid', required: true } }, {
			line: { type: 'belongs_to', target: 'order_line', foreign_key: 'order_line_id' },
		}),
	};
	const ctx = context([order, line, note, ticket]);
	const scopes = () => new Map(buildRelationGraph(ctx).tableScopes.map((e) => [e.table, e.scope]));
	const orderScope = { tenantScoped: false, softDelete: true, userTracking: false };

	it("a part's scope carries its owner's, and a part of a part nests it", () => {
		const lineScope = {
			tenantScoped: false,
			softDelete: false,
			userTracking: false,
			ownerScope: { table: 'orders', key: 'orderId', scope: orderScope },
		};
		expect(scopes().get('order_lines')).toEqual(lineScope);
		expect(scopes().get('line_notes')).toEqual({
			tenantScoped: false,
			softDelete: false,
			userTracking: false,
			ownerScope: { table: 'order_lines', key: 'orderLineId', scope: lineScope },
		});
	});

	it("a part of an owner that cannot drop a row emits nothing new (tenant-only or unscoped)", () => {
		const plain = { entry: order.entry, def: definition('order', 'orders') };
		const tenantOnly = {
			entry: order.entry,
			def: definition('order', 'orders', { tenant_id: { type: 'uuid', required: true } }, {}, { tenant_scoped: true }),
		};
		const tenantLine = {
			entry: line.entry,
			def: definition('order_line', 'order_lines', { tenant_id: { type: 'uuid', required: true } }, {
				order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' },
			}, { tenant_scoped: true }),
		};
		const of = (c: RelationsEmitContext) =>
			buildRelationGraph(c).tableScopes.find((e) => e.table === 'order_lines')?.scope;
		expect(of(context([plain, line]))).toBeNull();
		expect(of(context([tenantOnly, tenantLine]))?.ownerScope).toBeUndefined();
	});

	it("a part's edge to its owner is never null; the owner's soft delete would otherwise make it so", () => {
		expect(edge(ctx, 'order_lines', 'order').optional).toBe(false);
		expect(edge(ctx, 'line_notes', 'line').optional).toBe(false);
	});

	it('a reference to a part is optional once the part has an owner scope, over a NOT NULL key', () => {
		expect(edge(ctx, 'tickets', 'line').optional).toBe(true);
	});

	it("the manifest prints the owner's scope inside the part's constant", () => {
		const manifest = buildRelationsManifest(buildRelationGraph(ctx));
		expect(manifest).toContain(
			"export const ORDER_LINES_SCOPE = tableScope(schema.order_lines, { tenantScoped: false, softDelete: false, " +
				"userTracking: false, ownerScope: { table: schema.orders, key: 'orderId', " +
				"scope: { tenantScoped: false, softDelete: true, userTracking: false } } });",
		);
	});

	it("an owner's tenant axis is not repeated inside the EXISTS (the composite key pins it)", () => {
		const tenantOrder = {
			entry: order.entry,
			def: definition('order', 'orders', { tenant_id: { type: 'uuid', required: true } }, {}, {
				tenant_scoped: true,
				behaviors: ['soft_delete'],
			}),
		};
		const tenantLine = {
			entry: line.entry,
			def: definition('order_line', 'order_lines', { tenant_id: { type: 'uuid', required: true } }, {
				order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' },
			}, { tenant_scoped: true }),
		};
		const scope = buildRelationGraph(context([tenantOrder, tenantLine])).tableScopes.find(
			(e) => e.table === 'order_lines',
		)?.scope;
		expect(scope?.tenantScoped).toBe(true);
		expect(scope?.ownerScope?.scope).toEqual({ ...orderScope });
	});

	it('a part given no owner throws, as a child given no base does', () => {
		expect(() => entityScope(line.def, 'tenant_id', null)).toThrow(/is part_of 'order' but its owner was not supplied/);
	});

	// The review's case: `order_line` is a part AND a family base. Its child's scope follows the base's whole scope, so
	// the base's owner scope reaches the child with no rule of its own.
	it("a family base that is a part passes its owner's scope on to its children", () => {
		const base = {
			entry: line.entry,
			def: definition(
				'order_line',
				'order_lines',
				{ kind: { type: 'enum', choices: ['labor', 'other'], required: true } },
				{ order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } },
				{ discriminator: 'kind' },
			),
		};
		const labor = {
			entry: registryEntry('labor', 'labors'),
			def: definition('labor', 'labors', {}, {}, { inherits: 'order_line' }),
		};
		const graph = buildRelationGraph(context([order, base, labor]));
		expect(graph.tableScopes.find((e) => e.table === 'labors')?.scope?.baseScope).toEqual({
			table: 'order_lines',
			scope: {
				tenantScoped: false,
				softDelete: false,
				userTracking: false,
				ownerScope: { table: 'orders', key: 'orderId', scope: orderScope },
			},
		});
		// The child's edge to its base stays never-null: the child's own scope requires a base row that is in scope.
		expect(
			graph.tables.find((t) => t.table === 'labors')?.edges.find((e) => e.key === 'orderLine')?.optional,
		).toBe(false);
	});
});

describe("buildRelationGraph — a family's base follows its child's owner (FAM-2)", () => {
	const off = { tenantScoped: false, softDelete: false, userTracking: false };
	const entity = (name: string, fields = {}, relationships = {}, more = {}) => ({
		entry: registryEntry(name, `${name}s`),
		def: definition(name, `${name}s`, fields, relationships, more),
	});
	const item = entity('item', { kind: { type: 'enum', choices: ['clip', 'photo', 'text'], required: true } }, {}, { discriminator: 'kind' });
	const partOf = (target: string) => ({ [target]: { type: 'part_of', target, foreign_key: `${target}_id`, inverse: 'parts' } });
	const reel = entity('reel', {}, {}, { behaviors: ['soft_delete', 'user_tracking'] });
	const roll = entity('roll');
	const clip = entity('clip', {}, partOf('reel'), { inherits: 'item' });
	const photo = entity('photo', {}, partOf('roll'), { inherits: 'item' });
	const tag = entity('tag', {}, partOf('item'));
	const note = entity('note', { item_id: { type: 'uuid', required: true } }, { item: { type: 'belongs_to', target: 'item', foreign_key: 'item_id' } });
	const ctx = context([item, reel, roll, clip, photo, tag, note]);
	const scopeIn = (c: RelationsEmitContext, table: string) => buildRelationGraph(c).tableScopes.find((e) => e.table === table)?.scope;
	const ownerScope = { table: 'reels', key: 'reelId', scope: { ...off, softDelete: true, userTracking: true } };
	const children = [{ table: 'clips', ownerScope }];

	it("a base carries its child's own ownerScope, for the children whose owner can drop a row", () => {
		expect(scopeIn(ctx, 'clips')).toEqual({ ...off, ownerScope });
		expect(scopeIn(ctx, 'items')).toEqual({ ...off, children });
	});

	it('what follows the base has it too; the child leaves it out, its own ownerScope says it', () => {
		expect(scopeIn(ctx, 'tags')?.ownerScope).toEqual({ table: 'items', key: 'itemId', scope: { ...off, children } });
		expect(scopeIn(ctx, 'photos')).toBeNull();
	});

	it('a reference to the base can be null; the child’s edge to it still never is', () => {
		expect(edge(ctx, 'notes', 'item').optional).toBe(true);
		expect(edge(ctx, 'tags', 'item').optional).toBe(false);
		expect(edge(ctx, 'clips', 'item').optional).toBe(false);
	});

	it('its user axis counts: an upsert of the base guards its conflict', () => {
		expect(hasUserAxis(scopeIn(ctx, 'items')!)).toBe(true);
	});

	it('the manifest prints it inside the base’s constant', () => {
		expect(buildRelationsManifest(buildRelationGraph(ctx))).toContain(
			'export const ITEMS_SCOPE = tableScope(schema.items, { tenantScoped: false, softDelete: false, userTracking: false, ' +
				"children: [{ table: schema.clips, ownerScope: { table: schema.reels, key: 'reelId', " +
				'scope: { tenantScoped: false, softDelete: true, userTracking: true } } }] });',
		);
	});

	it('a base whose children follow nothing that can be hidden emits what it did', () => {
		const plainReel = { entry: reel.entry, def: definition('reel', 'reels') };
		expect(scopeIn(context([item, plainReel, roll, clip, photo, tag]), 'items')).toBeNull();
	});

	it('an owner chain back to the base is refused, not cut short', () => {
		const looped = { entry: reel.entry, def: definition('reel', 'reels', {}, partOf('item'), { behaviors: ['soft_delete'] }) };
		for (const from of ['items', 'clips', 'reels']) {
			expect(() => scopeIn(context([item, looped, clip]), from)).toThrow(/closes a cycle/);
		}
	});
});
