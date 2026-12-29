/**
 * Frontend emitter — the relation descriptor + typed graph accessors
 * (ADR-038, ADR-044 §5, FE-REL).
 *
 * Two kinds of file, both whole-set, complete-file, `@generated`:
 *
 *  - `graph.ts` — the client descriptor (FE-REL §3). The same edges REL-1 puts
 *    in `relations.ts`, keyed the same way, as a runtime value the browser can
 *    read. Emitted from REL-1's builder via `graph-model.ts`, so "both sides
 *    project from the same declared graph" is literal rather than aspirational.
 *  - `graph/<entity>.ts` — one fully generated accessor per `electric` entity
 *    with edges: an `<Entity>Include` type, an `<Entity>Graph<I>` result type,
 *    and a `use<Entity>Graph(id, include)` hook.
 *
 * ## Why fully generated (charter Q1, closed 2026-09-20)
 *
 * `@pattern-stack/frontend-patterns` has **zero** relation surface at any
 * published version, its collections are typed `any` (its own comment blames
 * the bundled TanStack DB), and the one place it derives a relation-shaped name
 * it re-pluralizes at runtime — the thing ADR-038 forbids. A traversal API over
 * `any` collections is untyped traversal, which is exactly the part worth
 * generating. `emit-store.ts` already reached this conclusion for FK resolvers;
 * this is the same call for the same measured reason (FE-REL §2).
 *
 * ## The query-count contract (charter I4, FE-REL §4.1)
 *
 * Server-side a traversal is literally one statement. On the client it cannot
 * be, and the reason is measured: TanStack DB has no array aggregate, so a
 * to-many cannot be folded into a nested array inside one result row — a join
 * fans out flat. So the invariant that carries I4's intent is:
 *
 *   > One live query per to-many relation OF THE ROOT. Never one per row.
 *
 * The generated module makes that countable by eye: exactly one `useLiveQuery`
 * for the root (carrying every to-one hop as a join) plus one per to-many
 * relation, all at the top level of the hook. There is no loop that could
 * produce an N+1, and the count does not depend on the data.
 *
 * A branch the caller did not ask for returns `undefined` from its query
 * function, which `useLiveQuery`'s second overload accepts as **disabled** —
 * so the number of queries actually RUN is a function of the include shape,
 * while the number of hooks stays static, as React requires.
 *
 * Depth: a to-one hop of a branch's target is joined into that branch's own
 * query (`opportunities: { with: { account: true } }` stays one query). A
 * to-many inside a branch is not in v1 — it needs client-side grouping of a
 * cartesian fan-out, and the honest version of that is its own unit. A
 * misspelled relation name is a compile error at either level (FE-REL §5).
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { ROWS_DIR } from './emit-rows';
import { type FlatChild, flatChild, withBanner, writeFile, type WriteFile } from './emit-utils';
import { emittedStem } from '../../config/file-naming.js';
import { LIVE_MODULE } from './emit-live';
import { resolvedBehaviorNames } from '../../patterns/implied-behaviors.js';
import {
	accessorNodes,
	type ClientGraph,
	type ClientGraphNode,
	type ClientRelation,
} from './graph-model';

const SOURCE_DESC_SET = 'the entity set';

/**
 * Where the graph tree lands, relative to the frontend out dir.
 *
 * FE-REL §3 drafted the descriptor as `generated/graph.ts` beside a
 * `generated/graph/` directory of accessors. That pair is an **ambiguous module
 * specifier** — `./graph` resolves to either file depending on the bundler — so
 * the descriptor moved inside the directory as `graph/descriptor.ts`, and
 * `graph/index.ts` re-exports both. Nothing else about §3 changed: the keys,
 * the edges and the `graph` export name are exactly as specified.
 */
export const GRAPH_DIR = 'graph';
export const GRAPH_FILE = 'descriptor.ts';

// ---------------------------------------------------------------------------
// graph.ts — the descriptor
// ---------------------------------------------------------------------------

/** Render one relation as an object literal line. */
function relationLiteral(rel: ClientRelation): string {
	const parts = [
		`kind: '${rel.kind}'`,
		`target: '${rel.target}'`,
		`from: '${rel.from}'`,
		`to: '${rel.to}'`,
	];
	if (rel.through) {
		parts.push(
			`through: { collection: '${rel.through.collection}', from: '${rel.through.from}', to: '${rel.through.to}' }`,
		);
	}
	if (rel.optional !== undefined) parts.push(`optional: ${rel.optional}`);
	return `\t\t${rel.key}: { ${parts.join(', ')} },`;
}

/**
 * `graph.ts` — the client relation descriptor.
 *
 * Keys are the collection names the store already uses (`entity.plural`) and
 * relation keys are the YAML relationship names camelCased — the SAME keys
 * REL-1 emits, so one name works on both sides of the wire.
 */
export function buildGraphFile(graph: ClientGraph): string {
	const nodeBlocks = graph.nodes.map((node) => {
		if (node.relations.length === 0) {
			const live = graph.junctions.some((j) => j.collectionKey === node.collection);
			const why = node.junction
				? ` // junction rows — ${live ? 'reachable as a to-many hop from either parent' : "this link isn't live"}`
				: '';
			return `\t${node.collection}: {},${why}`;
		}
		return `\t${node.collection}: {\n${node.relations.map(relationLiteral).join('\n')}\n\t},`;
	});

	const deferredBlock =
		graph.deferred.length > 0
			? `\n *\n * Accessors deliberately NOT emitted (the edges below are still declared):\n${graph.deferred
					.map((d) => ` *   - ${d.entity}: ${d.reason}`)
					.join('\n')}`
			: '';

	const names =
		graph.notLive.length === 0
			? `Both match the server manifest exactly, so one name works
 * on both sides of the wire.`
			: `A name here is the server manifest's, so one name works
 * on both sides of the wire.`;
	const notLiveBlock =
		graph.notLive.length > 0
			? `\n *\n * Relations of the server manifest left out, their target not being live:\n${graph.notLive
					.map((l) => ` *   - ${l.relation}: ${l.reason}`)
					.join('\n')}`
			: '';

	const body = `/**
 * The client relation graph — the same declaration the Drizzle manifest
 * (\`src/generated/relations.ts\`) is built from, projected onto the browser's
 * collections (ADR-044 §5).
 *
 * Collection keys are \`entity.plural\`; relation keys are the YAML relationship
 * names camelCased. ${names} Nothing here is re-pluralized — every name is
 * resolved through the cross-entity registry.${notLiveBlock}${deferredBlock}
 */
export const graph = {
${nodeBlocks.join('\n')}
} as const;

/** The graph's type, for deriving include and result types from. */
export type Graph = typeof graph;
`;
	return withBanner(SOURCE_DESC_SET, body);
}

// ---------------------------------------------------------------------------
// graph/<entity>.ts — the typed accessors
// ---------------------------------------------------------------------------

/** The row type name + import module for a relation's target. */
interface TargetNaming {
	className: string;
	camelName: string;
	/** The entity or link, by its YAML name. */
	name: string;
	/** The `rows/` file the row type comes from. */
	rowFile: string;
	/** The emitted collection export. */
	collectionVar: string;
	collectionFile: string;
	/** Its feed's name. */
	feed: string;
}

function targetNaming(
	rel: ClientRelation,
	graph: ClientGraph,
): TargetNaming | null {
	const node = graph.nodes.find((n) => n.collection === rel.target);
	// An entity with no edge of its own has no node, but it is a legitimate hop target.
	const entity = node?.entity ?? graph.leaves.find((e) => e.plural === rel.target);
	if (entity) {
		return {
			className: entity.className,
			camelName: entity.camelName,
			name: entity.name,
			rowFile: entity.fileStem,
			collectionVar: `${entity.camelName}Collection`,
			// A codegen-EMITTED path (`../collections/<stem>`), so it takes the
			// #695/#684 naming rule.
			collectionFile: emittedStem(entity.name),
			feed: entity.plural,
		};
	}
	if (node?.junction) {
		return {
			className: node.junction.className,
			camelName: node.junction.camelName,
			name: node.junction.name,
			rowFile: emittedStem(node.junction.name),
			collectionVar: `${node.junction.camelName}Collection`,
			collectionFile: emittedStem(node.junction.name),
			feed: node.junction.plural,
		};
	}
	return null;
}

/**
 * Aliases the generated query bodies bind. A relation whose key is one of these
 * would shadow the row it is joined onto, so it is a generation error rather
 * than a file that compiles into the wrong join.
 */
const RESERVED_QUERY_ALIASES = new Set(['row', 'link', 'q']);

/** A relation key that would collide with a generated query alias. */
export class ReservedRelationAliasError extends Error {
	constructor(
		readonly entity: string,
		readonly relation: string,
	) {
		super(
			`relation '${relation}' on '${entity}' cannot be emitted: the generated live ` +
				`query binds '${relation}' as a table alias already (reserved: ` +
				`${[...RESERVED_QUERY_ALIASES].join(', ')}). Rename the relationship in the YAML.`,
		);
		this.name = 'ReservedRelationAliasError';
	}
}

/**
 * A hop the generated query INNER-joins (RFC-0006 §3.4): a child's edge to its base.
 * A child's shape can hold rows whose base is not (or no longer) in the client's base collection — the base left
 * the base's shape — so the child row must not exist on the client until its base does, which makes the joined
 * row never absent, and the result type says so (no `| undefined`). The join sees only what the base collection
 * holds: a SOFT-DELETED base row is still synced (the collection reads the whole table), so the query adds
 * `isNull(base.deletedAt)` whenever the base has `soft_delete` (D14, RFC-0006 §3.4).
 */
const isInnerHop = (rel: ClientRelation): boolean => rel.inherits === 'base';

/**
 * Whether the base behind a child's inner hop has `soft_delete` (declared or pattern-implied) — then the generated
 * query also drops a child whose base row is soft-deleted, as the backend's base-lifecycle `EXISTS` does (D14,
 * RFC-0006 §3.4). The base collection syncs the whole table, so the join alone would still find that row. A context
 * with no `parsed` map cannot tell, and then the filter is not emitted (a registry-only fixture has no `deletedAt`
 * to read).
 */
function baseIsSoftDeleted(baseEntityName: string, ctx: FrontendEmitContext): boolean {
	const parsed = ctx.parsed.get(baseEntityName);
	if (!parsed) return false;
	return resolvedBehaviorNames(parsed.behaviors, { pattern: parsed.pattern, patterns: parsed.patterns }).includes(
		'soft_delete',
	);
}

/**
 * The feeds an accessor's queries read, each with when a problem of it is the accessor's: `null` is always, else any of the
 * conditions. Always: the root, and an inner hop, without which there is no row. A to-one hop is in its query whether it was
 * included or not, so until it has loaded the query waits for it, and its problem is why there is nothing to show. After
 * that, or refused, a hop nobody asked for is nobody's problem.
 */
function feedsRead(node: ClientGraphNode, naming: Map<string, TargetNaming>, graph: ClientGraph): Map<string, Set<string> | null> {
	const read = new Map<string, Set<string> | null>([[node.entity!.plural, null]]);
	const add = (feed: string | undefined, ...when: string[]): void => {
		if (feed === undefined || read.get(feed) === null) return;
		read.set(feed, new Set([...(read.get(feed) ?? []), ...when]));
	};
	const waits = (t: TargetNaming): string => `!${t.collectionVar}.isReady()`;

	for (const rel of node.relations) {
		const t = naming.get(rel.key);
		if (!t) continue;
		if (isInnerHop(rel)) read.set(t.feed, null);
		else if (rel.kind === 'one') add(t.feed, `inc.${rel.key}`, waits(t));
		else {
			add(graph.junctions.find((j) => j.collectionKey === rel.through?.collection)?.plural, `inc.${rel.key}`);
			add(t.feed, `inc.${rel.key}`);
			for (const nested of toOneRelations(graph.nodes.find((n) => n.collection === rel.target))) {
				const nt = targetNaming(nested, graph);
				if (nt) add(nt.feed, `inc.${rel.key} && (withOf(inc.${rel.key}).${nested.key} === true || ${waits(nt)})`);
			}
		}
	}
	return read;
}

/** The to-one relations of a node — the ones joinable into an existing query. */
function toOneRelations(node: ClientGraphNode | undefined): ClientRelation[] {
	return (node?.relations ?? []).filter((r) => r.kind === 'one');
}

/**
 * Build `graph/<entity>.ts` — the fully generated accessor for one entity.
 *
 * Emits, in order: the include type (with a nested `with` type per to-many
 * branch), the result type, and the hook.
 */
export function buildEntityGraphFile(
	node: ClientGraphNode,
	graph: ClientGraph,
	ctx: FrontendEmitContext,
): string {
	const entity = node.entity;
	if (!entity) throw new Error(`buildEntityGraphFile called for a non-entity node '${node.collection}'`);

	const ones = node.relations.filter((r) => r.kind === 'one');
	const manys = node.relations.filter((r) => r.kind === 'many');

	for (const rel of node.relations) {
		if (RESERVED_QUERY_ALIASES.has(rel.key)) {
			throw new ReservedRelationAliasError(entity.name, rel.key);
		}
		const targetNode = graph.nodes.find((n) => n.collection === rel.target);
		for (const nested of toOneRelations(targetNode)) {
			if (RESERVED_QUERY_ALIASES.has(nested.key)) {
				throw new ReservedRelationAliasError(entity.name, `${rel.key}.${nested.key}`);
			}
		}
	}

	// ── imports ───────────────────────────────────────────────────────────────
	// Every collection the hook touches: this entity, each relation target, and
	// each junction a to-many passes through. Deduped, sorted, and named through
	// the registry — never re-derived from a relation's target string.
	const collections = new Map<string, string>(); // file → var
	const rowTypes = new Map<string, string>(); // file → className
	collections.set(emittedStem(entity.name), `${entity.camelName}Collection`);
	rowTypes.set(entity.fileStem, entity.className);

	const naming = new Map<string, TargetNaming>();
	for (const rel of node.relations) {
		const t = targetNaming(rel, graph);
		if (!t) continue;
		naming.set(rel.key, t);
		collections.set(t.collectionFile, t.collectionVar);
		rowTypes.set(t.rowFile, t.className);
		if (rel.through) {
			const j = graph.junctions.find((x) => x.collectionKey === rel.through?.collection);
			// The key is a FILE STEM — it becomes `../collections/<stem>`. It must be
			// the #695/#684 naming rule, like every other entry in this map, not the
			// raw junction name (NAME-2: filesystem kebab).
			if (j) collections.set(emittedStem(j.name), `${j.camelName}Collection`);
		}
		// A to-many branch may nest the TARGET's to-one hops into its own query.
		const targetNode = graph.nodes.find((n) => n.collection === rel.target);
		for (const nested of toOneRelations(targetNode)) {
			const nt = targetNaming(nested, graph);
			if (!nt) continue;
			collections.set(nt.collectionFile, nt.collectionVar);
			rowTypes.set(nt.rowFile, nt.className);
		}
	}

	const collectionImports = [...collections.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([file, varName]) => `import { ${varName} } from '../collections/${file}';`)
		.join('\n');
	const typeImports = [...rowTypes.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([file, className]) => `import type { ${className} } from '../${ROWS_DIR}/${file}';`)
		.join('\n');
	// The flat type is the api client's (one owner); this file imports it to use and re-exports it below.
	// REL-1's edge marker (`isInnerHop`) and `flatChild` both say "this is a child"; they must agree, or this file would
	// import a type the api client does not export.
	const flat = flatChild(entity, ctx);
	const hasBaseHop = node.relations.some(isInnerHop);
	if (hasBaseHop && !flat) {
		throw new Error(
			`graph/${entity.name}: the relation graph marks '${entity.name}' as a child of its base, but the frontend ` +
				'cannot resolve that base or its discriminator, so `<Child>WithBase` would not exist.',
		);
	}
	const withBaseTypeImport = flat && hasBaseHop
		? `import type { ${flat.withBaseType} } from '../api/${entity.fileStem}';\n`
		: '';

	// ── the nested `with` types, one per to-many branch ───────────────────────
	const withTypeName = (rel: ClientRelation): string =>
		`${entity.className}${rel.key.charAt(0).toUpperCase()}${rel.key.slice(1)}With`;

	const withTypes: string[] = [];
	const branchTypes: string[] = [];
	for (const rel of manys) {
		const targetNode = graph.nodes.find((n) => n.collection === rel.target);
		const nested = toOneRelations(targetNode);
		const t = naming.get(rel.key);
		if (!t) continue;
		const wName = withTypeName(rel);
		const bName = `${entity.className}${rel.key.charAt(0).toUpperCase()}${rel.key.slice(1)}Row`;

		if (nested.length === 0) {
			withTypes.push(
				`/** \`${entity.name}.${rel.key}\` has no to-one hop to nest — \`with\` is empty. */\nexport type ${wName} = globalThis.Record<never, never>;`,
			);
			branchTypes.push(
				`/** \`${entity.name}.${rel.key}\` rows — nothing nests into them. */\ntype ${bName} = ${t.className};`,
			);
			continue;
		}

		const fields = nested
			.map((n) => {
				const nt = naming.get(n.key) ?? targetNaming(n, graph);
				return `\t/** ${t.className}.${n.key} → ${nt?.className ?? n.target} */\n\t${n.key}?: true;`;
			})
			.join('\n');
		withTypes.push(
			`/** To-one hops of ${t.className} that join into the \`${rel.key}\` branch's own query. */\nexport interface ${wName} {\n${fields}\n}`,
		);

		const clauses = nested
			.map((n) => {
				const nt = targetNaming(n, graph);
				const value = `${nt?.className ?? 'unknown'} | undefined`;
				return `\t(Sel<Sel<W, 'with'>, '${n.key}'> extends true ? { ${n.key}: ${value} } : unknown)`;
			})
			.join(' &\n');
		branchTypes.push(`type ${bName}<W> = ${t.className} &\n${clauses};`);
	}

	// ── the include type ──────────────────────────────────────────────────────
	const includeFields: string[] = [];
	for (const rel of ones) {
		const t = naming.get(rel.key);
		includeFields.push(
			`\t/** to-one → ${t?.className ?? rel.target}${rel.optional === false ? '' : ' | undefined'} */\n\t${rel.key}?: true;`,
		);
	}
	for (const rel of manys) {
		const t = naming.get(rel.key);
		const via = rel.through ? ` (through \`${rel.through.collection}\`)` : '';
		includeFields.push(
			`\t/** to-many → ${t?.className ?? rel.target}[]${via} — its own live query */\n\t${rel.key}?: true | { with?: ${withTypeName(rel)} };`,
		);
	}

	// ── the result type ───────────────────────────────────────────────────────
	const resultClauses: string[] = [];
	for (const rel of ones) {
		const t = naming.get(rel.key);
		// Left-joined, so the row may be absent — preserved as `| undefined`
		// exactly as measured (FE-REL §4.2), never narrowed to the bare type. The
		// one exception is the inner-joined child-to-base hop (RFC-0006 §3.4).
		const absent = isInnerHop(rel) ? '' : ' | undefined';
		resultClauses.push(
			`\t(Sel<I, '${rel.key}'> extends true ? { ${rel.key}: ${t?.className ?? 'unknown'}${absent} } : unknown)`,
		);
	}
	for (const rel of manys) {
		const bName = `${entity.className}${rel.key.charAt(0).toUpperCase()}${rel.key.slice(1)}Row`;
		const targetNode = graph.nodes.find((n) => n.collection === rel.target);
		const row =
			toOneRelations(targetNode).length === 0
				? bName
				: `${bName}<Sel<I, '${rel.key}'>>`;
		resultClauses.push(
			`\t(Sel<I, '${rel.key}'> extends undefined ? unknown : { ${rel.key}: Array<${row}> })`,
		);
	}

	// ── the hook body ─────────────────────────────────────────────────────────
	const rootJoins = ones
		.map((rel) => {
			const t = naming.get(rel.key);
			const join = isInnerHop(rel) ? 'innerJoin' : 'join';
			const live =
				isInnerHop(rel) && t && baseIsSoftDeleted(t.name, ctx)
					? `\n\t\t\t\t\t\t.where(({ ${rel.key} }) => isNull(${rel.key}.deletedAt))`
					: '';
			return `\t\t\t\t\t\t.${join}({ ${rel.key}: ${t?.collectionVar} }, ({ row, ${rel.key} }) =>\n\t\t\t\t\t\t\teq(row.${rel.from}, ${rel.key}.${rel.to}),\n\t\t\t\t\t\t)${live}`;
		})
		.join('\n');
	const rootSelectRefs = ['row', ...ones.map((r) => r.key)];
	const rootSelect = `\t\t\t\t\t\t.select(({ ${rootSelectRefs.join(', ')} }) => ({ ${rootSelectRefs.join(', ')} }))`;

	const branchHooks = manys
		.map((rel) => {
			const t = naming.get(rel.key);
			const targetNode = graph.nodes.find((n) => n.collection === rel.target);
			const nested = toOneRelations(targetNode);
			const nestedJoins = nested
				.map((n) => {
					const nt = targetNaming(n, graph);
					return `\t\t\t\t\t\t.join({ ${n.key}: ${nt?.collectionVar} }, ({ row, ${n.key} }) =>\n\t\t\t\t\t\t\teq(row.${n.from}, ${n.key}.${n.to}),\n\t\t\t\t\t\t)`;
				})
				.join('\n');
			const selectRefs = ['row', ...nested.map((n) => n.key)];
			const select = `\t\t\t\t\t\t.select(({ ${selectRefs.join(', ')} }) => ({ ${selectRefs.join(', ')} }))`;

			let source: string;
			if (rel.through) {
				const j = graph.junctions.find((x) => x.collectionKey === rel.through?.collection);
				// The junction hop: filter the LINK rows by the root id, then inner-join
				// the target. Inner, not left: a link row whose target is missing is not
				// a member of the set. One query, still — the fan-out is flat and each
				// link row yields at most one target row, so no grouping is needed.
				source = `q\n\t\t\t\t\t\t.from({ link: ${j?.camelName ?? 'unknown'}Collection })\n\t\t\t\t\t\t.where(({ link }) => eq(link.${rel.through.from}, id))\n\t\t\t\t\t\t.innerJoin({ row: ${t?.collectionVar} }, ({ link, row }) =>\n\t\t\t\t\t\t\teq(link.${rel.through.to}, row.${rel.to}),\n\t\t\t\t\t\t)`;
			} else {
				source = `q\n\t\t\t\t\t\t.from({ row: ${t?.collectionVar} })\n\t\t\t\t\t\t.where(({ row }) => eq(row.${rel.to}, id))`;
			}

			return `\t// \`${rel.key}\` — one live query, disabled unless it was included.
\tconst ${rel.key}Branch = useLiveQuery(
\t\t(q) =>
\t\t\tid !== null && id !== undefined && inc.${rel.key}
\t\t\t\t? ${source}
${nestedJoins ? `${nestedJoins}\n` : ''}${select}
\t\t\t\t: undefined,
\t\t[id, globalThis.Boolean(inc.${rel.key})],
\t);`;
		})
		.join('\n\n');

	const assembleOnes = ones
		.map((rel) => `\tif (inc.${rel.key}) out.${rel.key} = rootRow.${rel.key};`)
		.join('\n');

	const assembleManys = manys
		.map((rel) => {
			const targetNode = graph.nodes.find((n) => n.collection === rel.target);
			const nested = toOneRelations(targetNode);
			if (nested.length === 0) {
				return `\tif (inc.${rel.key}) {\n\t\tout.${rel.key} = (${rel.key}Branch.data ?? []).map((r) => ({ ...r.row }));\n\t}`;
			}
			const nestedWith = nested
				.map(
					(n) =>
						`\t\t\t...(withOf(inc.${rel.key}).${n.key} ? { ${n.key}: r.${n.key} } : {}),`,
				)
				.join('\n');
			return `\tif (inc.${rel.key}) {\n\t\tout.${rel.key} = (${rel.key}Branch.data ?? []).map((r) => ({\n\t\t\t...r.row,\n${nestedWith}\n\t\t}));\n\t}`;
		})
		.join('\n');

	const loadingRefs = ['root', ...manys.map((r) => `${r.key}Branch`)];
	const anyOf = (of: string[]): string => (of.length > 1 ? `(${of.join(' || ')})` : of.join());
	const problemArgs = [...feedsRead(node, naming, graph)]
		.map(([feed, when]) => `\t\t\t\t\t${when === null ? '' : `${anyOf([...when])} && `}'${feed}',`)
		.join('\n');

	const withOfHelper =
		manys.some((rel) => toOneRelations(graph.nodes.find((n) => n.collection === rel.target)).length > 0)
			? `
/** The \`with\` object of a branch's include value, or \`{}\` for a bare \`true\`. */
function withOf(value: unknown): globalThis.Record<string, unknown> {
	return typeof value === 'object' && value !== null && 'with' in value
		? ((value as { with?: globalThis.Record<string, unknown> }).with ?? {})
		: {};
}
`
			: '';

	const withBase = flat && hasBaseHop ? buildWithBaseHelper(node, naming, flat, ctx) : '';
	// The one hop that is not left-joined (RFC-0006 §3.4) — said only where it applies.
	const innerNote = ones.some(isInnerHop)
		? ' — except a child\'s hop to its base, which is inner-joined and so is \`T\`'
		: '';

	const usesIsNull = ones.some((r) => {
		const t = naming.get(r.key);
		return isInnerHop(r) && t !== undefined && baseIsSoftDeleted(t.name, ctx);
	});
	const body = `import { eq, ${usesIsNull ? 'isNull, ' : ''}useLiveQuery${withBase ? ', type InitialQueryBuilder' : ''} } from '@tanstack/react-db';

${collectionImports}

import { useFeedLoading, useFeedProblem } from '../${LIVE_MODULE}';
${typeImports}
${withBaseTypeImport}
/**
 * Read a key off an include literal that may omit it.
 *
 * \`I['${ones[0]?.key ?? manys[0]?.key ?? 'rel'}']\` alone would be an error for a literal that does not
 * carry the key; this resolves to \`undefined\` instead, which is what the
 * result type branches on.
 */
type Sel<I, K extends globalThis.PropertyKey> = K extends keyof I ? I[K] : undefined;

${withTypes.join('\n\n')}

/**
 * The relations of ${entity.className} that are navigable on the client.
 *
 * A misspelled key is a compile error here, nested or not (FE-REL §5). The
 * include literal is inferred at the CALL SITE — annotating a \`const\` with this
 * type widens it and loses the exact result shape, the same caveat REL-2
 * records for the server side.
 */
export interface ${entity.className}Include {
${includeFields.join('\n')}
}

${branchTypes.join('\n')}

/**
 * The result of {@link use${entity.className}Graph} for a given include.
 *
 * A to-one hop is \`T | undefined\` (it is left-joined)${innerNote}; a to-many is \`T[]\`. A
 * relation that was not included is not on the type at all, so reading it is a
 * compile error rather than \`undefined\` at runtime.
 */
export type ${entity.className}Graph<I extends ${entity.className}Include> = ${entity.className} &
${resultClauses.join(' &\n')};

/** What every graph hook returns. */
export interface ${entity.className}GraphResult<I extends ${entity.className}Include> {
	data: ${entity.className}Graph<I> | undefined;
	isLoading: boolean;
	/** True while there is a \`problem\`, too. */
	isError: boolean;
	/** What is wrong with a feed this reads, so that rows are missing or may be old. */
	problem: globalThis.ReturnType<typeof useFeedProblem>;
}
${withOfHelper}${withBase}
/**
 * Traverse the graph from one ${entity.className}.
 *
 * \`\`\`ts
 * const { data } = use${entity.className}Graph(id, { ${manys[0]?.key ?? ones[0]?.key ?? 'rel'}: true });
 * \`\`\`
 *
 * Queries issued: **1 for the root** (carrying every to-one hop as a join) plus
 * **one per to-many relation that was included** — ${manys.length} possible, all
 * visible below. Never one per row: there is no loop here that could produce an
 * N+1 (charter I4, FE-REL §4.1). A branch that was not included returns
 * \`undefined\` from its query function, which \`useLiveQuery\` treats as disabled,
 * so it costs nothing while keeping the hook count static as React requires.
 */
export function use${entity.className}Graph<const I extends ${entity.className}Include>(
	id: string | null | undefined,
	include: I,
): ${entity.className}GraphResult<I> {
	// Widened once: the generic \`I\` is for the CALLER's result type; the body
	// reads the include as plain data.
	const inc = include as ${entity.className}Include;

	// The root row, with every to-one hop joined in. One query regardless of
	// how many to-one relations the entity has.
	const root = useLiveQuery(
		(q) =>
			id !== null && id !== undefined
				? q
						.from({ row: ${entity.camelName}Collection })
						.where(({ row }) => eq(row.id, id))
${rootJoins ? `${rootJoins}\n` : ''}${rootSelect}
				: undefined,
		[id],
	);

${branchHooks}

	// What is wrong with a feed these queries read. A hop nobody asked for counts until it has loaded: the query waits for it.
	const feeds =
		id === null || id === undefined
			? []
			: ([
${problemArgs}
				] as const);
	const problem = useFeedProblem(...feeds);
	const loading = useFeedLoading(...feeds);
	const isLoading = problem === null && (loading || ${loadingRefs.map((r) => `${r}.isLoading`).join(' || ')});
	const isError = problem !== null || ${loadingRefs.map((r) => `${r}.isError`).join(' || ')};

	const rootRow = root.data?.[0];
	if (!rootRow) return { data: undefined, isLoading, isError, problem };

	const out: globalThis.Record<string, unknown> = { ...rootRow.row };
${assembleOnes}
${assembleManys}

	// The one cast in the file, and it is the boundary cast: \`out\` is assembled
	// from the include at runtime, and \`${entity.className}Graph<I>\` is the same
	// shape derived from it at compile time. Every property put on \`out\` above is
	// guarded by the same \`inc.<rel>\` check the type branches on.
	return { data: out as ${entity.className}Graph<I>, isLoading, isError, problem };
}
`;
	return withBanner(`entities/${entity.name}.yaml`, body);
}

/**
 * The `<Child>WithBase` helper of an `electric` child (RFC-0006 §3.4), or `''` for any
 * other entity: the flat type (the backend's `<Child>Flat`, on the client), the query
 * fragment (child ⋈ base on id — the caller adds where / orderBy / limit) and the two
 * hooks. The join is an INNER join, which is the point: a child whose base is absent
 * from the client disappears from every list with no client code. A `sync: api` child
 * never reaches here (it has no accessor module) — its REST routes already return the
 * flat shape.
 */
function buildWithBaseHelper(
	node: ClientGraphNode,
	naming: Map<string, TargetNaming>,
	flat: FlatChild,
	ctx: FrontendEmitContext,
): string {
	const entity = node.entity;
	const baseRel = node.relations.find(isInnerHop);
	const base = baseRel ? naming.get(baseRel.key) : undefined;
	if (!entity || !baseRel || !base) return '';

	const { className, camelName, classNamePlural, pluralCamelName } = entity;
	const type = flat.withBaseType;
	const fragment = `${pluralCamelName}WithBase`;
	const merged = '{ ...r.base, ...r.row }';
	// D14: a soft-deleted base hides its child, as the backend's base-lifecycle EXISTS does.
	const liveBase = baseIsSoftDeleted(base.name, ctx)
		? `\n\t\t.where(({ base }) => isNull(base.deletedAt))`
		: '';
	return `
/**
 * The backend's \`${className}Flat\`, on the client. Owned by the api client (\`api/${entity.fileStem}.ts\`, which every
 * sync mode emits, so a \`sync: api\` child has it too) and re-exported here: one definition, one owner.
 */
export type { ${type} };

/**
 * ${pluralCamelName} ⋈ ${baseRel.target} on id — a query fragment: add where / orderBy / limit to it.
 *
 * An INNER join: a ${entity.name} row does not exist on the client until its base does
 * (RFC-0006 §3.4)${liveBase ? ', and not while its base is soft-deleted' : ''}. Refs are \`row\` (the ${entity.name}) and \`base\` (the ${baseRel.key}).
 */
export function ${fragment}(q: InitialQueryBuilder) {
	return q
		.from({ row: ${camelName}Collection })
		.innerJoin({ base: ${base.collectionVar} }, ({ row, base }) => eq(row.id, base.id))${liveBase};
}

/** Every ${entity.name} with its base's columns — one live query. */
export function use${classNamePlural}WithBase(): {
	data: ${type}[];
	isLoading: boolean;
	isError: boolean;
	problem: globalThis.ReturnType<typeof useFeedProblem>;
} {
	const result = useLiveQuery((q) =>
		${fragment}(q).select(({ row, base }) => ({ row, base })),
	);
	const problem = useFeedProblem('${entity.plural}', '${base.feed}');
	const loading = useFeedLoading('${entity.plural}', '${base.feed}');
	return {
		data: (result.data ?? []).map((r): ${type} => (${merged})),
		isLoading: problem === null && (loading || result.isLoading),
		isError: problem !== null || result.isError,
		problem,
	};
}

/** One ${entity.name} with its base's columns, or \`undefined\` until both rows are on the client. */
export function use${className}WithBase(id: string | null | undefined): {
	data: ${type} | undefined;
	isLoading: boolean;
	isError: boolean;
	problem: globalThis.ReturnType<typeof useFeedProblem>;
} {
	const result = useLiveQuery(
		(q) =>
			id !== null && id !== undefined
				? ${fragment}(q)
						.where(({ row }) => eq(row.id, id))
						.select(({ row, base }) => ({ row, base }))
				: undefined,
		[id],
	);
	const feeds = id === null || id === undefined ? [] : (['${entity.plural}', '${base.feed}'] as const);
	const problem = useFeedProblem(...feeds);
	const loading = useFeedLoading(...feeds);
	const first = result.data?.[0];
	return {
		data: first ? ((r): ${type} => (${merged}))(first) : undefined,
		isLoading: problem === null && (loading || result.isLoading),
		isError: problem !== null || result.isError,
		problem,
	};
}
`;
}

/**
 * `graph/index.ts` — the descriptor plus every emitted accessor, entity-name
 * sorted. The root barrel exports this one module, so `./graph` is
 * unambiguous.
 */
export function buildGraphIndexFile(nodes: ClientGraphNode[]): string {
	const lines = [
		"export * from './descriptor';",
		...nodes.filter((n) => n.entity).map((n) => `export * from './${n.entity?.name}';`),
	];
	return withBanner(SOURCE_DESC_SET, `${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------------------
// Emit
// ---------------------------------------------------------------------------

export interface EmitGraphResult {
	written: string[];
	/** Entities that got an accessor module, entity-name sorted. */
	accessors: string[];
}

/**
 * Emit `graph.ts` and the `graph/` accessor tree into `outDir`.
 *
 * Takes the ALREADY-BUILT client graph: `emitFrontendSet` builds it once and
 * threads it through, so the cross-mode check (which throws) runs exactly once
 * per emit and every step sees the same projection.
 */
export function emitGraph(
	ctx: FrontendEmitContext,
	outDir: string,
	graph: ClientGraph | null,
	write: WriteFile = writeFile,
): EmitGraphResult {
	if (!graph || !graph.nodes.some((n) => n.relations.length > 0)) {
		return { written: [], accessors: [] };
	}

	const written: string[] = [];
	const graphPath = join(outDir, GRAPH_DIR, GRAPH_FILE);
	write(graphPath, buildGraphFile(graph));
	written.push(graphPath);

	const nodes = accessorNodes(graph, ctx);
	for (const node of nodes) {
		const filePath = join(outDir, GRAPH_DIR, `${node.entity?.name}.ts`);
		write(filePath, buildEntityGraphFile(node, graph, ctx));
		written.push(filePath);
	}

	const indexPath = join(outDir, GRAPH_DIR, 'index.ts');
	write(indexPath, buildGraphIndexFile(nodes));
	written.push(indexPath);

	return { written, accessors: nodes.map((n) => n.entity?.name ?? '').filter(Boolean) };
}
