/**
 * Frontend emitter: `rows/<entity>.ts`, the row types of the browser (SYNC-3 step 2, `docs/specs/SYNC-3.md`). Types only.
 *
 * What a row and each shape of it holds is `deriveProjectRows`' (`src/derived/rows/`); this prints it, and answers the
 * other emitters which type name a place in the generated code hands out and which paths of an answer are dates.
 *
 * A context with no `definitions` (a registry-only test fixture) has no rows: every name is the class name, and no
 * answer has a date.
 */

import { join } from 'node:path';
import { emittedStem } from '../../config/file-naming.js';
import { datePaths, deriveProjectRows, type ProjectRows, type RowField, type RowHop, type ShapeNode } from '../../derived/rows/index.js';
import { resolveSync } from '../../derived/sync/mode';
import { isEncrypted } from '../../../runtime/base-classes/encrypted.js';
import type { ColumnKind } from '../../derived/tables/types.js';
import { TIME_VALUES } from '../../schema/field-time.js';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';
import { REQUEST_MODULE, entityRoutes, flatChild, withBanner, writeFile, type FlatChild, type WriteFile } from './emit-utils';
import type { ClientGraph } from './graph-model';

export const ROWS_DIR = 'rows';

const SOURCE_DESC_SET = 'the entity set';

const cache = new WeakMap<FrontendEmitContext, ProjectRows | null>();

export function projectRows(ctx: FrontendEmitContext): ProjectRows | null {
	const known = cache.get(ctx);
	if (known !== undefined) return known;
	const rows = ctx.definitions
		? deriveProjectRows({
				definitions: ctx.definitions,
				junctions: ctx.junctions ?? [],
				tenancyColumn: ctx.config.tenancyColumn,
				tablePrefix: ctx.config.tablePrefix,
				behaviorsTimezone: ctx.config.behaviorsTimezone,
			})
		: null;
	cache.set(ctx, rows);
	return rows;
}

function entityRows(name: string, ctx: FrontendEmitContext) {
	const rows = projectRows(ctx);
	if (!rows) return null;
	const found = rows.entities.get(name);
	if (!found) throw new Error(`[codegen] frontend: '${name}' is in the registry and has no entity YAML in the set.`);
	return found;
}

/** An encrypted column is never named in browser code. */
const shown = <O extends string>(fields: readonly RowField<O>[]): RowField<O>[] => fields.filter((f) => !isEncrypted(f.column, f.kind));

const quote = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const union = (values: readonly string[]): string => values.map(quote).join(' | ');

const TS_TYPE: Readonly<Record<ColumnKind, (choices: readonly string[] | null) => string>> = {
	uuid: () => 'string',
	string: () => 'string',
	integer: () => 'number',
	decimal: () => 'string',
	boolean: () => 'boolean',
	date: () => TIME_VALUES.day.ts,
	instant: () => TIME_VALUES.moment.ts,
	json: () => 'unknown',
	enum: (choices) => (choices && choices.length > 0 ? union(choices) : 'string'),
};

function fieldType(field: { kind: ColumnKind; isArray: boolean; nullable: boolean; choices: readonly string[] | null }): string {
	const one = TS_TYPE[field.kind](field.choices);
	const value = field.isArray ? (one.includes('|') ? `(${one})[]` : `${one}[]`) : one;
	return field.nullable && value !== 'unknown' ? `${value} | null` : value;
}

/** The type names a type body names, by the row file (`stem`) that has each. */
type Uses = Map<string, Set<string>>;

/** The api client's `CustomFields`, under a name no entity's row type has. */
const CUSTOM_FIELDS = 'RuntimeCustomFields';

const classNameOf = (name: string, ctx: FrontendEmitContext): EntityRegistryEntry => {
	const found = (ctx.project ?? ctx.entities).find((e) => e.name === name);
	if (!found) throw new Error(`[codegen] frontend: a row names '${name}', which is not in the registry.`);
	return found;
};

function hopType(hop: RowHop, ctx: FrontendEmitContext, uses: Uses): string {
	const target = classNameOf(hop.target.entity, ctx);
	const name = `${target.className}${hop.target.shape === 'asPart' ? 'AsPart' : 'Reference'}`;
	uses.set(target.fileStem, new Set([...(uses.get(target.fileStem) ?? []), name]));
	if (hop.many) return `${name}[]`;
	return hop.nullable ? `${name} | null` : name;
}

function objectType(node: Pick<ShapeNode, 'fields' | 'hops' | 'customFields'>, ctx: FrontendEmitContext, uses: Uses): string {
	const lines = [
		...shown(node.fields).map((f) => `\t${f.prop}: ${fieldType(f)};`),
		...(node.customFields ? [`\tfields: ${CUSTOM_FIELDS};`] : []),
		...node.hops.map((h) => `\t${h.key}: ${hopType(h, ctx, uses)};`),
	];
	return lines.length > 0 ? `{\n${lines.join('\n')}\n}` : 'globalThis.Record<never, never>';
}

/** `<Base>` less its discriminator, and the child's own: the flat row of a family child, as `<Child>WithBase` has it. */
function composed(entity: EntityRegistryEntry, flat: FlatChild, uses: Uses): string {
	uses.set(flat.base.fileStem, new Set([...(uses.get(flat.base.fileStem) ?? []), flat.base.className]));
	return `globalThis.Omit<${flat.base.className}, ${quote(flat.discriminatorProp)}> & ${entity.className}`;
}

/** The properties of a shape's own row, hops aside: its columns, and `fields` where it holds custom fields. */
function ownProps(node: Pick<ShapeNode, 'fields' | 'customFields'>): string[] {
	return [...shown(node.fields).map((f) => f.prop), ...(node.customFields ? ['fields'] : [])];
}

/** The properties a list row has, when that is less than a row of the table; `null`: all of them. */
function listColumns(name: string, ctx: FrontendEmitContext): string[] | null {
	const found = entityRows(name, ctx);
	if (!found) return null;
	const list = ownProps(found.summary);
	const whole = ownProps({ fields: found.table, customFields: found.row.customFields });
	return whole.every((prop) => list.includes(prop)) ? null : list;
}

/** The entities that need a row file: the browser's, the base of a kind, and whatever a shape of one nests. */
function rowEntities(ctx: FrontendEmitContext): { names: string[]; parts: Set<string> } {
	const names = new Set<string>();
	const parts = new Set<string>();
	const visit = (name: string): void => {
		if (names.has(name)) return;
		names.add(name);
		const flat = flatChild(classNameOf(name, ctx), ctx);
		if (flat) visit(flat.base.name);
		const found = entityRows(name, ctx)!;
		for (const node of [found.reference, found.summary, found.detailed]) walk(node);
	};
	const walk = (node: ShapeNode): void => {
		for (const hop of node.hops) {
			if (hop.target.shape === 'asPart') {
				parts.add(hop.target.entity);
				walk(hop.target);
			}
			visit(hop.target.entity);
		}
	};
	for (const e of ctx.entities) visit(e.name);
	return { names: [...names].sort((a, b) => a.localeCompare(b)), parts };
}

/** The `AsPart` node of an entity: the same wherever it is nested, so the first one found. */
function asPartNode(name: string, ctx: FrontendEmitContext): ShapeNode {
	const find = (node: ShapeNode): ShapeNode | null => {
		for (const hop of node.hops) {
			if (hop.target.shape !== 'asPart') continue;
			const found = hop.target.entity === name ? hop.target : find(hop.target);
			if (found) return found;
		}
		return null;
	};
	for (const rows of projectRows(ctx)!.entities.values()) {
		const found = find(rows.detailed) ?? find(rows.summary);
		if (found) return found;
	}
	throw new Error(`[codegen] frontend: '${name}' is nested as a part and no shape nests it.`);
}

function imports(uses: Uses, own: string): string {
	const lines = [...uses.entries()]
		.filter(([stem]) => stem !== own)
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([stem, names]) => `import type { ${[...names].sort().join(', ')} } from './${stem}';`);
	return lines.length > 0 ? `${lines.join('\n')}\n\n` : '';
}

/** The comment of each row type. It names a feed, a write or a route only where the entity has one. */
function rowComments(entity: EntityRegistryEntry, ctx: FrontendEmitContext): { row: string; summary: string; detailed: string; cached: string } {
	const routes = entityRoutes(entity, ctx);
	const writes = routes.create || routes.update;
	const carried = [
		...(isLive(entity, ctx) && ctx.entities.some((e) => e.name === entity.name) ? ['what its live feed carries'] : []),
		// A family child's write answers with the flat row, not with this one.
		...(writes && !flatChild(entity, ctx) ? ['what a write answers'] : []),
	];
	const rest = [...(routes.list ? ['a list'] : []), ...(routes.get ? ['one record'] : []), ...(writes ? ['a write'] : [])];
	return {
		row: carried.length > 0 ? `A row of this table: ${carried.join(', and ')}.` : 'A row of this table.',
		summary: routes.list ? 'What a list answers with.' : 'The summary shape of a row.',
		detailed: routes.get ? 'What `get` answers with.' : 'The detailed shape of a row.',
		cached:
			rest.length === 0
				? 'What a row kept in the browser is sure to have.'
				: rest.length === 1
					? `What is always there in a row read over REST and kept in the browser: what ${rest[0]} answers with.`
					: `What is always there in a row read over REST and kept in the browser: ${rest.slice(0, -1).join(', ')} and ${rest.at(-1)}\n * all put rows into one collection, so only what each of them answers with is promised.`,
	};
}

export function buildEntityRowsFile(entity: EntityRegistryEntry, ctx: FrontendEmitContext, isPart: boolean): string {
	const found = entityRows(entity.name, ctx)!;
	const { className } = entity;
	const uses: Uses = new Map();
	const flat = flatChild(entity, ctx);
	const declare = (comment: string, name: string, body: string): string => `/** ${comment} */\nexport type ${name} = ${body};`;

	const summary = flat
		? composed(entity, flat, uses)
		: objectType(found.summary, ctx, uses);
	const detailed = flat ? composed(entity, flat, uses) : objectType(found.detailed, ctx, uses);
	const columns = listColumns(entity.name, ctx);
	const cached = flat ? `${className}Summary` : columns ? `globalThis.Pick<${className}, ${union(columns)}>` : className;

	const comments = rowComments(entity, ctx);
	const types = [
		declare(comments.row, className, objectType({ fields: found.table, hops: [], customFields: found.row.customFields }, ctx, uses)),
		declare('What another row\'s answer nests to name this one.', `${className}Reference`, objectType(found.reference, ctx, uses)),
		declare(comments.summary, `${className}Summary`, summary),
		declare(comments.detailed, `${className}Detailed`, detailed),
		...(isPart
			? (() => {
					const node = asPartNode(entity.name, ctx);
					return [declare("What its owner's answer nests.", `${className}AsPart`, objectType(node, ctx, uses))];
				})()
			: []),
		declare(comments.cached, `${className}Cached`, cached),
	];

	const body = types.join('\n\n');
	// A type only, so no cycle: the api client imports no row file.
	const client = body.includes(`: ${CUSTOM_FIELDS};`) ? `import type { CustomFields as ${CUSTOM_FIELDS} } from '../${REQUEST_MODULE}';\n` : '';
	const others = imports(uses, entity.fileStem);
	const head = client && !others ? `${client}\n` : `${client}${others}`;

	return withBanner(`entities/${entity.name}.yaml`, `${head}${body}\n`);
}

function buildLinkRowsFile(link: ClientGraph['junctions'][number], ctx: FrontendEmitContext): string {
	const found = projectRows(ctx)!.links.get(link.name);
	if (!found) throw new Error(`[codegen] frontend: the link '${link.name}' has no rows.`);
	const lines = shown(found.table).map((f) => `\t${f.prop}: ${fieldType(f)};`);
	return withBanner(
		`junctions/${link.name}.yaml`,
		`/** A row of this link: what its live feed carries. */\nexport type ${link.className} = {\n${lines.join('\n')}\n};\n`,
	);
}

/** The class names of the entities with a row file, which are the names of their row types. */
export function rowClassNames(ctx: FrontendEmitContext): string[] {
	return rowEntities(ctx).names.map((name) => classNameOf(name, ctx).className).sort((a, b) => a.localeCompare(b));
}

/** Emit `rows/<entity>.ts`, one for each link with a collection, and their barrel. Returns written paths. */
export function emitRows(ctx: FrontendEmitContext, outDir: string, graph: ClientGraph | null, write: WriteFile = writeFile): string[] {
	if (!projectRows(ctx)) return [];
	const { names, parts } = rowEntities(ctx);
	const links = graph?.junctions ?? [];
	const files: [string, string][] = [
		...names.map((name): [string, string] => {
			const entity = classNameOf(name, ctx);
			return [entity.fileStem, buildEntityRowsFile(entity, ctx, parts.has(name))];
		}),
		...links.map((link): [string, string] => [emittedStem(link.name), buildLinkRowsFile(link, ctx)]),
	];
	const stems = files.map(([stem]) => stem).sort((a, b) => a.localeCompare(b));
	const index = withBanner(SOURCE_DESC_SET, `${stems.map((stem) => `export type * from './${stem}';`).join('\n')}\n`);
	return [...files, ['index', index] as const].map(([stem, content]) => {
		const path = join(outDir, ROWS_DIR, `${stem}.ts`);
		write(path, content);
		return path;
	});
}

export interface ClientRowTypes {
	/** A row of the table. */
	row: string;
	/** What the collection and the hooks hand out: the feed's row for a live entity, else what is always there. */
	held: string;
	/** `false`: the list route answers with less than a row of the table. */
	listIsRow: boolean;
}

export function isLive(entity: EntityRegistryEntry, ctx: FrontendEmitContext): boolean {
	return resolveSync(entity.sync, ctx.config.globalSyncMode).mode === 'electric';
}

export function clientRowTypes(entity: EntityRegistryEntry, ctx: FrontendEmitContext): ClientRowTypes {
	const { className } = entity;
	const cached = projectRows(ctx) ? `${className}Cached` : className;
	return {
		row: className,
		held: isLive(entity, ctx) ? className : cached,
		listIsRow: flatChild(entity, ctx) !== null || listColumns(entity.name, ctx) === null,
	};
}

/** `true`: `detailed` has a hop, or a column, that the hooks' row (`held`) lacks. */
export function detailedHasMore(entity: EntityRegistryEntry, ctx: FrontendEmitContext): boolean {
	const found = entityRows(entity.name, ctx);
	if (!found) return false;
	// What `held` names: the feed's table for a live entity, else what a list answers with.
	const held = new Set(ownProps(isLive(entity, ctx) ? { fields: found.table, customFields: found.row.customFields } : found.summary));
	return found.detailed.hops.length > 0 || ownProps(found.detailed).some((prop) => !held.has(prop));
}

/**
 * The type a lookup or a resolver hands out. One that is filled from REST as well as from a feed holds rows of both, so it
 * promises what both have (a family child's REST row has every column of its table).
 */
export function lookupType(entity: EntityRegistryEntry, ctx: FrontendEmitContext, filledOverRest: boolean): string {
	const { row, held } = clientRowTypes(entity, ctx);
	if (!isLive(entity, ctx)) return held;
	return filledOverRest && flatChild(entity, ctx) === null && projectRows(ctx) ? `${entity.className}Cached` : row;
}

/** The shapes whose JSON a client reads, and the date paths of each. */
export function shapeDates(entity: EntityRegistryEntry, ctx: FrontendEmitContext): { row: string[][]; summary: string[][]; detailed: string[][] } {
	const found = entityRows(entity.name, ctx);
	const paths = (node: ShapeNode | undefined): string[][] => (node ? datePaths(node).map((p) => [...p.path]) : []);
	return { row: paths(found?.row), summary: paths(found?.summary), detailed: paths(found?.detailed) };
}

/** The props of a row a caller may name, or `null` where the context has no rows. A child's are the flat row's. */
export function rowProps(entity: EntityRegistryEntry, ctx: FrontendEmitContext): ReadonlySet<string> | null {
	const found = entityRows(entity.name, ctx);
	return found ? new Set(ownProps(found.row)) : null;
}

/** The columns of a table whose name is not the row's: `[column, property]`, which a live collection's mapper prints. */
export function renamedColumns(name: string, ctx: FrontendEmitContext, link = false): [string, string][] {
	const rows = projectRows(ctx);
	const table = link ? rows?.links.get(name)?.table : rows?.entities.get(name)?.table;
	return shown<string>(table ?? []).flatMap((f) => (f.column === f.prop ? [] : [[f.column, f.prop] as [string, string]]));
}

/** The kinds of date a table has, which its feed's parser reads. */
export function tableDateKinds(name: string, ctx: FrontendEmitContext, link = false): Set<string> {
	const rows = projectRows(ctx);
	const table = link ? rows?.links.get(name)?.table : rows?.entities.get(name)?.table;
	return new Set((table ?? []).flatMap((f) => (f.date === null ? [] : [f.date])));
}
