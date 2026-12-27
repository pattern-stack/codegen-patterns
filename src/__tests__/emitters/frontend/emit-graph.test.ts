/**
 * Frontend graph accessors — the RULES (FE-REL §6.3).
 *
 * The golden tree locks the bytes; these lock the decisions, so a regression
 * names itself instead of arriving as a diff hunk:
 *
 *  - a cross-mode hop is a generation error, not a degraded fetch loop (§4.4);
 *  - an `api` root is a DEFERRAL, visible in the output, not an error (§4.3);
 *  - junction collections exist only where junction rows can reach the browser;
 *  - the query count is a function of the include SHAPE, never of the data (I4);
 *  - re-emitting the same context is byte-identical (charter I2).
 *
 * Fixtures go through the REAL schemas for REL-1's reason: a fixture the parser
 * would reject cannot quietly pass here, and the `required`/`nullable` defaults
 * these tests lean on are the parser's rather than a hand-written approximation.
 */

import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';

import {
	buildClientGraph,
	junctionCollectionEntry,
} from '../../../emitters/frontend/graph-model';
import {
	buildEntityGraphFile,
	buildGraphFile,
	emitGraph,
	ReservedRelationAliasError,
} from '../../../emitters/frontend/emit-graph';
import { emitFrontendSet } from '../../../emitters/frontend';
import type { FrontendEmitContext } from '../../../emitters/frontend/types';
import {
	EntityDefinitionSchema,
	type EntityDefinition,
} from '../../../schema/entity-definition.schema';
import {
	JunctionDefinitionSchema,
	type JunctionDefinition,
} from '../../../schema/junction-definition.schema';
import { config, entry, parsedEntity } from './_helpers';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function definition(
	name: string,
	plural: string,
	fields: Record<string, unknown> = {},
	relationships: Record<string, unknown> = {},
): EntityDefinition {
	return EntityDefinitionSchema.parse({
		entity: { name, plural },
		fields,
		relationships,
	});
}

function junction(left: string, right: string): JunctionDefinition {
	return JunctionDefinitionSchema.parse({ pattern: 'Junction', between: [left, right] });
}

/**
 * An `account` ← `contact` pair with both directions declared, plus an
 * edge-less `tag` so a junction can be added without colliding with account's
 * own `contacts` key (REL-1 rejects two relations under one key, and rightly).
 */
function pairContext(opts: {
	accountSync?: 'api' | 'electric' | null;
	contactSync?: 'api' | 'electric' | null;
	/** `tag`'s; the account's when it isn't given. */
	tagSync?: 'api' | 'electric' | null;
	globalSyncMode?: 'api' | 'electric';
	/** Add the `account ↔ tag` junction (and the `tag` entity it needs). */
	withJunction?: boolean;
	extraRelations?: Record<string, unknown>;
} = {}): FrontendEmitContext {
	const account = entry('account', 'accounts', opts.accountSync ?? null);
	const contact = entry('contact', 'contacts', opts.contactSync ?? null);
	const tag = entry('tag', 'tags', opts.tagSync ?? opts.accountSync ?? null);
	const entities = opts.withJunction ? [account, contact, tag] : [account, contact];

	const definitions = new Map<string, EntityDefinition>([
		[
			'account',
			definition(
				'account',
				'accounts',
				{ name: { type: 'string', required: true } },
				{
					contacts: { type: 'has_many', target: 'contact', foreign_key: 'account_id' },
					...(opts.extraRelations ?? {}),
				},
			),
		],
		[
			'contact',
			definition(
				'contact',
				'contacts',
				{ account_id: { type: 'uuid', required: true } },
				{ account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
			),
		],
		['tag', definition('tag', 'tags', { label: { type: 'string', required: true } })],
	]);

	return {
		entities,
		parsed: new Map(entities.map((e) => [e.name, parsedEntity(e)])),
		config: config({ globalSyncMode: opts.globalSyncMode ?? 'electric' }),
		definitions,
		junctions: opts.withJunction ? [junction('account', 'tag')] : [],
	};
}

// ---------------------------------------------------------------------------

describe('a relation from a live entity to one that is not live is left out (FE-REL §4.4)', () => {
	const mixed = () => pairContext({ accountSync: 'electric', contactSync: 'api' });
	const keys = (graph: ReturnType<typeof buildClientGraph>, collection: string) =>
		graph.nodes.find((n) => n.collection === collection)?.relations.map((r) => r.key);

	it('drops the relation from the live side and keeps the other side', () => {
		const graph = buildClientGraph(mixed());
		expect(keys(graph, 'accounts')).toEqual([]);
		// The `api` root's edges stay declared: its accessors are deferred, not dropped.
		expect(keys(graph, 'contacts')).toEqual(['account']);
	});

	it('warns, naming the entity, the relation, the target and the line that would bring it in', () => {
		expect(buildClientGraph(mixed()).warnings).toContain(
			"account.contacts: 'contact' is not live, and 'account' is, so the browser has nothing to join — " +
				"relation skipped. To bring it in, write 'sync: electric' on 'contact'",
		);
	});

	it('leaves nothing of it in the accessor files', () => {
		const dir = mkdtempSync(join(tmpdir(), 'fe-graph-cross-'));
		try {
			const ctx = mixed();
			emitGraph(ctx, dir, buildClientGraph(ctx));
			expect(existsSync(join(dir, 'graph', 'account.ts'))).toBe(false);
			expect(readFileSync(join(dir, 'graph', 'descriptor.ts'), 'utf-8')).not.toContain("target: 'contacts'");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	/** The descriptor of a context, and the graph it was printed from. */
	const described = (ctx: ReturnType<typeof mixed>) => {
		const graph = buildClientGraph(ctx);
		return { graph, text: buildGraphFile(graph) };
	};

	it('says of a link that is not live that it is not, and points nobody at its rows', () => {
		for (const ctx of [
			pairContext({ accountSync: 'electric', contactSync: 'electric', tagSync: 'api', withJunction: true }),
			pairContext({ accountSync: 'api', contactSync: 'api', globalSyncMode: 'api', withJunction: true }),
		]) {
			const { graph, text } = described(ctx);
			expect(text).toContain("accountTags: {}, // junction rows — this link isn't live");
			expect(text).not.toContain('reachable');
			expect(graph.warnings.filter((w) => w.includes('its rows'))).toEqual([]);
		}
		const live = described(pairContext({ accountSync: 'electric', contactSync: 'electric', withJunction: true }));
		expect(live.text).toContain('accountTags: {}, // junction rows — reachable as a to-many hop from either parent');
	});

	it('names in the descriptor each relation it left out, and only then stops saying the key sets match', () => {
		const { text } = described(mixed());
		expect(text).toContain(" *   - account.contacts: 'contact' is not live\n");
		expect(text).not.toContain('match the server manifest exactly');
		const same = described(pairContext({ accountSync: 'electric', contactSync: 'electric' })).text;
		expect(same).toContain('match the server manifest exactly');
		expect(same).not.toContain('left out');
	});

	it('says nothing when both sides sync the same way', () => {
		for (const ctx of [
			pairContext({ accountSync: 'electric', contactSync: 'electric' }),
			pairContext({ accountSync: 'api', contactSync: 'api', globalSyncMode: 'api' }),
		]) {
			expect(buildClientGraph(ctx).warnings.filter((w) => w.includes('is not live'))).toEqual([]);
		}
	});

	it('drops a link one of whose ends does not sync, naming the entity to write it on', () => {
		// `junction new` emits no controller, so a link that isn't live has no way into the browser. Both the hop through it
		// and the row-level edge to the link table go.
		const graph = buildClientGraph(pairContext({ accountSync: 'electric', contactSync: 'electric', tagSync: 'api', withJunction: true }));
		expect(keys(graph, 'accounts')).toEqual(['contacts']);
		expect(graph.warnings).toContain(
			"account.accountTags: the link 'account_tag' is not live, because 'tag' is not, and 'account' is, so the browser " +
				"has nothing to join — relation skipped. To bring it in, write 'sync: electric' on 'tag'",
		);
		expect(graph.warnings).toContain(
			"account.tags: 'tag' is not live, and 'account' is, so the browser has nothing to join — " +
				"relation skipped. To bring it in, write 'sync: electric' on 'tag'",
		);
	});
});

describe('an `api` root is a visible deferral, not an error (FE-REL §4.3)', () => {
	const ctx = pairContext({
		accountSync: 'api',
		contactSync: 'api',
		globalSyncMode: 'api',
	});
	const graph = buildClientGraph(ctx);

	it('still declares the edges', () => {
		const accounts = graph.nodes.find((n) => n.collection === 'accounts');
		expect(accounts?.relations.map((r) => r.key)).toEqual(['contacts']);
	});

	it('records every api entity as deferred, with REL-2 as the reason', () => {
		expect(graph.deferred.map((d) => d.entity).sort()).toEqual(['account', 'contact']);
		expect(graph.deferred[0]?.reason).toContain('REL-2');
	});

	it('writes the deferral into the descriptor rather than dropping it silently', () => {
		const dir = mkdtempSync(join(tmpdir(), 'fe-graph-def-'));
		try {
			emitGraph(ctx, dir, graph);
			const descriptor = readFileSync(join(dir, 'graph', 'descriptor.ts'), 'utf-8');
			expect(descriptor).toContain('Accessors deliberately NOT emitted');
			expect(descriptor).toContain('account');
			// …and no accessor module was written for them.
			expect([...new Glob('**/*.ts').scanSync(dir)].sort()).toEqual([
				'graph/descriptor.ts',
				'graph/index.ts',
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('junction collections exist only where junction rows can sync', () => {
	const linksOf = (opts: Parameters<typeof pairContext>[0]) => buildClientGraph(pairContext({ ...opts, withJunction: true })).junctions.map((j) => j.name);

	it('are emitted when both the entities they join sync, whatever the project says', () => {
		expect(linksOf({})).toEqual(['account_tag']);
		for (const globalSyncMode of ['api', 'electric'] as const) {
			expect(linksOf({ accountSync: 'electric', contactSync: 'electric', globalSyncMode })).toEqual(['account_tag']);
		}
	});

	it('are NOT emitted when neither does — there is no REST surface for them', () => {
		for (const globalSyncMode of ['api', 'electric'] as const) {
			expect(linksOf({ accountSync: 'api', contactSync: 'api', globalSyncMode })).toEqual([]);
		}
	});

	it('leave with an entity the frontend does not have, and the edge to them says so', () => {
		const ctx = pairContext({ withJunction: true });
		const graph = buildClientGraph({ ...ctx, project: ctx.entities, entities: ctx.entities.filter((e) => e.name !== 'tag') });
		expect(graph.junctions).toEqual([]);
		expect(graph.nodes.map((n) => n.collection)).toEqual(['accounts', 'contacts']);
		expect(graph.warnings.filter((w) => w.includes('accountTags'))).toEqual([
			"account.accountTags: 'account_tag' joins 'tag', which has no way for its rows to reach the browser (api: false, or no rest in expose:), so the frontend does not have it — relation skipped",
		]);
	});

	it('derive their naming from REL-1 identity, with the composite key columns', () => {
		const j = junctionCollectionEntry(junction('opportunity', 'contact'), '');
		expect(j).toEqual({
			name: 'opportunity_contact',
			plural: 'opportunity_contacts',
			table: 'opportunity_contacts',
			collectionKey: 'opportunityContacts',
			camelName: 'opportunityContact',
			className: 'OpportunityContact',
			keyColumns: ['opportunityId', 'contactId'],
		});
	});

	it('name their SQL table through tables.prefix; the collection key stays on the plural (TABLE-0)', () => {
		const j = junctionCollectionEntry(junction('opportunity', 'contact'), 'app_');
		expect(j.table).toBe('app_opportunity_contacts');
		expect(j.plural).toBe('opportunity_contacts');
		expect(j.collectionKey).toBe('opportunityContacts');
	});

	it('are not navigator roots — their own edges are reported, not emitted', () => {
		const ctx = pairContext({ withJunction: true });
		const graph = buildClientGraph(ctx);
		const node = graph.nodes.find((n) => n.collection === 'accountTags');
		expect(node?.relations).toEqual([]);
		expect(
			graph.warnings.some((w) => w.includes('accountTags') && w.includes('not client-navigable')),
		).toBe(true);
	});
});

describe('the query count is a function of the include shape (charter I4)', () => {
	const ctx = pairContext({ withJunction: true });
	const graph = buildClientGraph(ctx);
	const node = graph.nodes.find((n) => n.collection === 'accounts');
	const source = buildEntityGraphFile(node!, graph, ctx);

	it('emits one useLiveQuery for the root plus one per to-many relation', () => {
		const manyCount = node!.relations.filter((r) => r.kind === 'many').length;
		const queries = source.match(/useLiveQuery\(/g) ?? [];
		expect(manyCount).toBeGreaterThan(0);
		expect(queries.length).toBe(1 + manyCount);
	});

	it('has no loop that could issue a query per row', () => {
		// The only `.map(` in the body is the pure row-shaping one, and there is
		// no `for`/`while`/`await` anywhere — an N+1 has nowhere to hide.
		expect(source).not.toMatch(/\bfor\s*\(/);
		expect(source).not.toMatch(/\bwhile\s*\(/);
		expect(source).not.toMatch(/\bawait\b/);
	});

	it('disables a branch that was not included instead of running it', () => {
		expect(source).toContain(': undefined,');
		expect(source).toContain('inc.contacts');
	});

	it('joins a to-one hop into the query that already carries its source row', () => {
		const contactNode = graph.nodes.find((n) => n.collection === 'contacts');
		const contactSource = buildEntityGraphFile(contactNode!, graph, ctx);
		// `contact belongs_to account` is a to-one: joined into the ROOT query, so
		// the hook count is unchanged by it.
		expect(contactSource).toContain('.join({ account: accountCollection }');
		const manyCount = contactNode!.relations.filter((r) => r.kind === 'many').length;
		expect((contactSource.match(/useLiveQuery\(/g) ?? []).length).toBe(1 + manyCount);
	});
});

describe('the emitted types', () => {
	const ctx = pairContext({ withJunction: true });
	const graph = buildClientGraph(ctx);
	const source = buildEntityGraphFile(
		graph.nodes.find((n) => n.collection === 'accounts')!,
		graph,
		ctx,
	);

	it('type a to-many as an array and a to-one as `| undefined`', () => {
		expect(source).toContain('contacts: Array<');
		const contactSource = buildEntityGraphFile(
			graph.nodes.find((n) => n.collection === 'contacts')!,
			graph,
			ctx,
		);
		expect(contactSource).toContain('{ account: Account | undefined }');
	});

	it('gate every relation on the include, so an omitted one is not on the type', () => {
		expect(source).toContain("Sel<I, 'contacts'> extends undefined ? unknown :");
	});

	it('infer the include at the call site (`const` type parameter)', () => {
		expect(source).toContain('<const I extends AccountInclude>');
	});
});

describe('a relation key that would shadow a query alias is an error', () => {
	it('throws naming the relation and the reserved set', () => {
		const ctx = pairContext({
			extraRelations: {
				row: { type: 'has_many', target: 'contact', foreign_key: 'account_id' },
			},
		});
		const graph = buildClientGraph(ctx);
		const node = graph.nodes.find((n) => n.collection === 'accounts');
		expect(() => buildEntityGraphFile(node!, graph, ctx)).toThrow(ReservedRelationAliasError);
	});
});

describe('emission is idempotent (charter I2)', () => {
	it('re-emitting the same context is byte-identical', () => {
		const ctx = pairContext({ withJunction: true });
		const a = mkdtempSync(join(tmpdir(), 'fe-graph-a-'));
		const b = mkdtempSync(join(tmpdir(), 'fe-graph-b-'));
		try {
			emitFrontendSet(ctx, a);
			emitFrontendSet(ctx, b);
			const filesA = [...new Glob('**/*.ts').scanSync(a)].sort();
			const filesB = [...new Glob('**/*.ts').scanSync(b)].sort();
			expect(filesA).toEqual(filesB);
			expect(filesA).toContain('graph/descriptor.ts');
			expect(filesA).toContain('graph/account.ts');
			// NAME-2 (#695): the emitted stem is kebab. The junction's table stays
			// `account_tags` and its YAML `junctions/account_tag.yaml`.
			expect(filesA).toContain('collections/account-tag.ts');
			for (const rel of filesA) {
				expect(readFileSync(join(a, rel), 'utf-8'), rel).toBe(
					readFileSync(join(b, rel), 'utf-8'),
				);
			}
		} finally {
			rmSync(a, { recursive: true, force: true });
			rmSync(b, { recursive: true, force: true });
		}
	});

	it('emits nothing graph-shaped for a context with no definitions', () => {
		const ctx = pairContext();
		const bare: FrontendEmitContext = {
			entities: ctx.entities,
			parsed: ctx.parsed,
			config: ctx.config,
		};
		const dir = mkdtempSync(join(tmpdir(), 'fe-graph-bare-'));
		try {
			emitFrontendSet(bare, dir);
			expect([...new Glob('graph/**/*.ts').scanSync(dir)]).toEqual([]);
			expect(readFileSync(join(dir, 'index.ts'), 'utf-8')).not.toContain("'./graph/index'");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
