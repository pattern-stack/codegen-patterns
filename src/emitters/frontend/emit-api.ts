/**
 * Frontend emitter — REST api client (ADR-038, FE-2).
 *
 * Emits `api/client.ts` (base fetch transport: baseURL + auth header), a
 * per-entity `api/<entity>.ts` (list/get/create/update/delete against the
 * generated NestJS controller routes), and `api/index.ts` (barrel).
 *
 * The api client owns transport; collections in `api` sync mode call into it
 * rather than inlining a fetch.
 */

import { join } from 'node:path';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';
import { sortEntities } from './types';
import { projectRows, ROWS_DIR, rowProps, shapeDates } from './emit-rows';
import { WORKSPACE_MODULE } from './emit-workspace';
import { flatChild, entityRoutes, hasCustomFields, withBanner, writeFile, writeInputs, type WriteFile } from './emit-utils';

const SOURCE_DESC_SET = 'the entity set';

/**
 * The types `api/client.ts` exports, the last three only where an entity has custom fields. A row type of the same name is an
 * entity's, which the root barrel lets win.
 */
export const CLIENT_TYPES = ['DatePaths', 'InputOf', 'ListQuery', 'Page', 'CustomFields', 'CustomFieldsInput', 'WithCustomFields'] as const;
type ClientType = (typeof CLIENT_TYPES)[number];

/** A tenant's own fields: which keys there are is in its database, so a type says only what kinds of value there can be. */
const CUSTOM_FIELD_TYPES = `
/**
 * The custom fields of a record, by key. One with no value isn't there. A number is text, a moment too, an option is its key
 * and several are a list of keys.
 */
export type CustomFields = globalThis.Record<string, string | boolean | string[] | undefined>;

/** Custom fields in a write. One left out stays as it is, and \`null\` clears it. */
export type CustomFieldsInput = globalThis.Record<string, string | number | boolean | string[] | null | undefined>;

/** What a route answers for an entity that has custom fields. */
export type WithCustomFields<TRow> = TRow & { fields: CustomFields };
`;

/**
 * `api/client.ts` — the base fetch transport. baseURL resolves to `API_BASE_URL`
 * (imported) when `apiBaseUrlImport` is set, else the literal `apiUrl`. When an
 * auth function is configured, every request sends an `Authorization` header.
 */
export function buildClientFile(ctx: FrontendEmitContext): string {
	const { config } = ctx;
	const importLines: string[] = [];

	if (config.apiBaseUrlImport) {
		importLines.push(`import { API_BASE_URL } from '${config.apiBaseUrlImport}';`);
	}
	if (config.authFunction) {
		importLines.push(`import { ${config.authFunction} } from '${config.authImport}';`);
	}

	const baseUrlConst = config.apiBaseUrlImport
		? 'const BASE_URL = API_BASE_URL;'
		: `const BASE_URL = '${config.apiUrl}';`;

	const authHeaderBlock = config.authFunction
		? `\tconst headers: Record<string, string> = {
\t\t'Content-Type': 'application/json',
\t\tAuthorization: ${config.authFunction}(),
\t};`
		: `\tconst headers: Record<string, string> = {
\t\t'Content-Type': 'application/json',
\t};`;

	// ID-1: a project with `identity:` names the workspace on every request, by the one function (`emit-workspace.ts`).
	const named = config.workspaceFrom !== null;
	if (named) importLines.push(`import { inWorkspace } from '../${WORKSPACE_MODULE}';`);

	const imports = importLines.length > 0 ? `${importLines.join('\n')}\n\n` : '';

	const body = `${imports}${baseUrlConst}

/** Hard upper bound on a single list fetch — mirrors the backend pageSize clamp. */
export const MAX_PAGE_SIZE = 200;

/**
 * Pagination envelope returned by every \`GET /<entities>\` (pagination-by-default).
 * Mirrors the backend \`Page<T>\` runtime contract
 * (\`@pattern-stack/codegen/runtime/http/pagination\`); duplicated here so the
 * generated frontend data layer carries no backend import. \`nextCursor\` is
 * contract-stable (the backend emits it from day one) — the offset engine
 * ignores it on request for now.
 */
export interface Page<T> {
\titems: T[];
\tpage: number;
\tpageCount: number;
\ttotal: number;
\tpageSize: number;
\tnextCursor: string | null;
}

/**
 * Request query for a list endpoint: page-based pagination, the sort and the include (allowlisted by \`api.includes\` in
 * the entity YAML). All keys optional — the first page is the default. It takes no filter: the backend refuses a key it
 * doesn't take (filters go to the search, \`queries: - name: search\`).
 */
export interface ListQuery {
\tpage?: number;
\tcursor?: string;
\tpageSize?: number;
\tsort_by?: string;
\tsort_order?: 'asc' | 'desc';
\t/** Related rows to add. They are in no type, and their dates stay the text the server sent. */
\tinclude?: string;
}

/**
 * A write's body: the row's columns a caller sets, each optional here (the backend says which a create needs). Every other
 * column is the server's, and a body that holds one is refused, so a whole row does not compile: send what changes.
 */
export type InputOf<TRow, TKey extends PropertyKey> = globalThis.Partial<globalThis.Pick<TRow, globalThis.Extract<keyof TRow, TKey>>> & {
	[K in globalThis.Exclude<keyof TRow, TKey>]?: never;
};
${ctx.entities.some((e) => hasCustomFields(e, ctx)) ? CUSTOM_FIELD_TYPES : ''}
/**
 * Serialize a {@link ListQuery} into a querystring (leading \`?\`), skipping
 * undefined/null values. Returns \`''\` for an empty/absent query so an
 * unfiltered \`list()\` hits the bare route.
 */
export function toListQueryString(query?: ListQuery): string {
\tif (!query) return '';
\tconst params = new URLSearchParams();
\tfor (const [key, value] of Object.entries(query)) {
\t\tif (value === undefined || value === null) continue;
\t\tparams.set(key, String(value));
\t}
\tconst qs = params.toString();
\treturn qs ? \`?\${qs}\` : '';
}

/** Where the dates are in an answer: the keys to each, with \`*\` for every entry of a list. */
export type DatePaths = readonly (readonly string[])[];

/**
 * Turns the text at each path into a \`Date\`, in place. A day (\`2026-01-31\`) is its midnight in UTC. A path that isn't
 * in the answer, or ends in null, is left as it is.
 */
export function reviveDates(answer: unknown, paths: DatePaths): void {
\tfor (const path of paths) revive(answer, path);
}

function revive(node: unknown, [key, ...rest]: readonly string[]): void {
\tif (key === undefined || node === null || typeof node !== 'object') return;
\tif (key === '*') {
\t\tif (Array.isArray(node)) for (const entry of node) revive(entry, rest);
\t\treturn;
\t}
\tconst record = node as globalThis.Record<string, unknown>;
\tconst value = record[key];
\tif (rest.length > 0) revive(value, rest);
\telse if (typeof value === 'string') record[key] = new Date(value);
}

/**
 * Base REST transport for \`api\` sync-mode collections and entity api clients.
 * Throws on non-2xx; returns parsed JSON with the dates at \`dates\` read, or \`undefined\` when the answer has no body,
 * as a delete's.
 */
export async function request<T>(
\tmethod: string,
\tpath: string,
\tbody?: unknown,
\tdates: DatePaths = [],
): Promise<T> {
${authHeaderBlock}

${named ? '\tconst sent = inWorkspace({ path, headers });\n\n' : ''}\tconst res = await fetch(\`\${BASE_URL}\${${named ? 'sent.path' : 'path'}}\`, {
\t\tmethod,
\t\theaders${named ? ': sent.headers' : ''},
\t\tbody: body === undefined ? undefined : JSON.stringify(body),
\t});

\tif (!res.ok) {
\t\tthrow new Error(\`\${method} \${path} → \${res.status} \${res.statusText}\`);
\t}

\tconst text = await res.text();
\tif (text === '') return undefined as T;
\tconst answer: unknown = JSON.parse(text);
\treviveDates(answer, dates);
\treturn answer as T;
}
`;
	return withBanner(SOURCE_DESC_SET, body);
}

/**
 * `api/<entity>.ts` — per-entity REST methods over the generated controller
 * routes (update is `PATCH`, the backend controller's verb). The row
 * types are `rows/`'s, and each call hands the client the date paths of the shape
 * its route answers with.
 */
export function buildEntityApiFile(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	const { camelName, plural, className, name } = entity;
	const flat = flatChild(entity, ctx);
	// A child speaks the FLAT contract (RFC-0006 §5): reads return the base's columns and its own, and a write
	// takes them too (no `kind`: the route is the kind). The row type `<Class>` is the table, which is neither.
	// Else each call is typed by what its route answers with: a list the summary, `get` the detailed, a write the row.
	const rows = projectRows(ctx) !== null;
	// With custom fields each answer has `fields` besides. (An entity with a base, or with kinds, can't have them.)
	const custom = hasCustomFields(entity, ctx);
	const readType = (shape: 'Summary' | 'Detailed' | ''): string => {
		if (flat) return flat.withBaseType;
		const row = `${className}${rows ? shape : ''}`;
		return custom ? `RuntimeWithCustomFields<${row}>` : row;
	};
	const listType = readType('Summary');
	const getType = readType('Detailed');
	const rowType = readType('');
	const dates = shapeDates(entity, ctx);
	const inputs = writeInputs(entity, ctx);
	const named = rowProps(entity, ctx);
	const unknown = [...(inputs?.create.keys ?? []), ...(inputs?.update.keys ?? [])].filter((k) => named !== null && !named.has(k) && !(custom && k === 'fields'));
	if (unknown.length > 0) {
		throw new globalThis.Error(`[codegen] frontend: a write of '${name}' takes '${unknown.join("', '")}', which no row of it has.`);
	}
	const inputBody = (row: string, keys: string[]): string => `RuntimeInputOf<${row}, ${keys.length > 0 ? keys.map((k) => `'${k}'`).join(' | ') : 'never'}>`;
	const rowInput = `globalThis.Partial<${className}>`;
	const routes = entityRoutes(entity, ctx);
	const flatTypes = flat
		? `
/** The backend's \`${className}Flat\`, on the client: the base's columns and the child's own (RFC-0006 §3.4). */
export type ${flat.withBaseType} = globalThis.Omit<${flat.base.className}, '${flat.discriminatorProp}'> & ${className};

/** A flat create / update body: the base's fields and the child's, without the discriminator (the route is the kind). */
export type ${flat.flatInputType} = ${inputBody(flat.withBaseType, inputs!.create.keys)};
`
		: '';
	const inputRow = custom ? `${className} & { fields: RuntimeCustomFieldsInput }` : className;
	const inputTypes =
		flat || inputs === null
			? ''
			: [
					...(routes.create ? [`\n/** A create's body: the columns a caller sets. */\nexport type ${inputs.create.type} = ${inputBody(inputRow, inputs.create.keys)};\n`] : []),
					...(routes.update ? [`\n/** An update's body: the fields that change. */\nexport type ${inputs.update.type} = ${inputBody(inputRow, inputs.update.keys)};\n`] : []),
				].join('');
	const baseImport = flat ? `import type { ${flat.base.className} } from '../${ROWS_DIR}/${flat.base.fileStem}';\n` : '';
	// A mutation with no route (RFC-0006 §4.1 for a base whose every kind has a child; `generate: { writes: false }`)
	// takes `never`, so nothing can call it, and it issues no request. It is still on the object because
	// `EntityApi` requires the key. The reason is the derivation's (`entityRoutes().why`), never this file's guess.
	const missing = (verb: string, route: string, why: string | undefined): string => {
		const reason = why ?? 'not generated';
		return `\t/** No \`${verb} ${route}\`: ${reason.replace(/\*\//g, '* /')}. */\n`;
	};
	const reject = (key: string, why: string | undefined): string =>
		`Promise.reject(new globalThis.Error(${JSON.stringify(`${name} has no ${key} route: ${why ?? 'not generated'}`)}))`;
	const rowDates = dates.row.length > 0 ? ', ROW_DATES' : '';
	const listDates = dates.summary.length > 0 ? ', undefined, LIST_DATES' : '';
	const getDates = dates.detailed.length > 0 ? ', undefined, DETAIL_DATES' : '';
	const createMethod = routes.create
		? `\tcreate: (data: ${inputs?.create.type ?? rowInput}): Promise<${rowType}> =>\n\t\trequest<${rowType}>('POST', '/${plural}', data${rowDates}),\n\n`
		: `${missing('POST', `/${plural}`, routes.why.create)}\tcreate: (_data: never): Promise<${className}> =>\n\t\t${reject('create', routes.why.create)},\n\n`;
	const updateMethod = routes.update
		? `\tupdate: (id: string, data: ${inputs?.update.type ?? rowInput}): Promise<${rowType}> =>\n\t\trequest<${rowType}>('PATCH', \`/${plural}/\${id}\`, data${rowDates}),\n\n`
		: `${missing('PATCH', `/${plural}/:id`, routes.why.update)}\tupdate: (_id: string, _data: never): Promise<${className}> =>\n\t\t${reject('update', routes.why.update)},\n\n`;
	const deleteMethod = routes.delete
		? `\tdelete: (id: string): Promise<void> =>\n\t\trequest<void>('DELETE', \`/${plural}/\${id}\`),\n`
		: `${missing('DELETE', `/${plural}/:id`, routes.why.delete)}\tdelete: (_id: never): Promise<void> =>\n\t\t${reject('delete', routes.why.delete)},\n`;

	// The same for the reads of an entity with no REST: its rows come as a feed, and there is nothing to request. Their
	// parameters stay as they are, because the store's types ask for them.
	const listMethod = routes.list
		? `\t/**
\t * Fetch one page of ${plural} (pagination-by-default). Threads page/cursor/
\t * pageSize/sort + the include into the querystring; returns the
\t * \`Page<${listType}>\` envelope. Call with no args for the first page.
\t */
\tlist: (query?: RuntimeListQuery): Promise<RuntimePage<${listType}>> =>
\t\trequest<RuntimePage<${listType}>>('GET', \`/${plural}\${toListQueryString(query)}\`${listDates}),

\t/**
\t * Full-fetch escape hatch (LANDMINE 1): every ${className} across all pages as a
\t * flat array. Pages through the envelope until exhausted so off-page FK
\t * resolution (resolvers/lookups) stays correct under pagination-by-default —
\t * the backing collection only holds the current page, so FK targets that live
\t * on another page would otherwise resolve to undefined. Used to hydrate the
\t * store's resolvers/lookups; NOT for rendering a paged table.
\t */
\tlistAll: async (query?: globalThis.Omit<RuntimeListQuery, 'page' | 'pageSize' | 'cursor'>): Promise<${listType}[]> => {
\t\tconst all: ${listType}[] = [];
\t\tlet page = 1;
\t\tlet pageCount = 1;
\t\tdo {
\t\t\tconst result = await request<RuntimePage<${listType}>>(
\t\t\t\t'GET',
\t\t\t\t\`/${plural}\${toListQueryString({ ...query, page, pageSize: MAX_PAGE_SIZE })}\`,${listDates ? `\n\t\t\t\tundefined,\n\t\t\t\tLIST_DATES,` : ''}
\t\t\t);
\t\t\tall.push(...result.items);
\t\t\tpageCount = result.pageCount;
\t\t\tpage += 1;
\t\t} while (page <= pageCount);
\t\treturn all;
\t},

`
		: `${missing('GET', `/${plural}`, routes.why.list)}\tlist: (_query?: RuntimeListQuery): Promise<RuntimePage<${listType}>> =>\n\t\t${reject('list', routes.why.list)},\n\n` +
			`${missing('GET', `/${plural}`, routes.why.list)}\tlistAll: (_query?: globalThis.Omit<RuntimeListQuery, 'page' | 'pageSize' | 'cursor'>): Promise<${listType}[]> =>\n\t\t${reject('list', routes.why.list)},\n\n`;
	const getMethod = routes.get
		? `\tget: (id: string): Promise<${getType}> =>\n\t\trequest<${getType}>('GET', \`/${plural}/\${id}\`${getDates}),\n\n`
		: `${missing('GET', `/${plural}/:id`, routes.why.get)}\tget: (_id: string): Promise<${getType}> =>\n\t\t${reject('get', routes.why.get)},\n\n`;
	const { list, get, create, update, delete: del } = routes;
	const constant = (constName: string, paths: string[][], used: boolean, prefix: string[] = []): string =>
		used && paths.length > 0
			? `const ${constName}: RuntimeDatePaths = [\n${paths.map((p) => `\t[${[...prefix, ...p].map((k) => `'${k}'`).join(', ')}],`).join('\n')}\n];\n`
			: '';
	const constants = [
		constant('ROW_DATES', dates.row, create || update),
		constant('LIST_DATES', dates.summary, list, ['items', '*']),
		constant('DETAIL_DATES', dates.detailed, get),
	].join('');
	const own = [
		className,
		...(rows && !flat ? [`${className}Summary`, ...(get || !routes.get ? [`${className}Detailed`] : [])] : []),
	];
	// The client's types under other names, so an entity's own type may have theirs (an entity called `page`).
	const clientType = (type: ClientType): string => `type ${type} as Runtime${type}`;
	const imports = [
		...(constants ? [clientType('DatePaths')] : []),
		...(list ? ['MAX_PAGE_SIZE'] : []),
		...(flatTypes.includes('RuntimeInputOf<') || inputTypes.includes('RuntimeInputOf<') ? [clientType('InputOf')] : []),
		...(inputTypes.includes('RuntimeCustomFieldsInput') ? [clientType('CustomFieldsInput')] : []),
		clientType('ListQuery'),
		clientType('Page'),
		...(custom ? [clientType('WithCustomFields')] : []),
		...(list || get || create || update || del ? ['request'] : []),
		...(list ? ['toListQueryString'] : []),
	];

	const body = `import { ${imports.join(', ')} } from './client';
import type { ${own.join(', ')} } from '../${ROWS_DIR}/${entity.fileStem}';
${baseImport}${flatTypes}${inputTypes}
${constants ? `\n/** Which parts of each route's answer are dates. */\n${constants}` : ''}export const ${camelName}Api = {
${listMethod}${getMethod}${createMethod}${updateMethod}${deleteMethod}};
`;
	return withBanner(`entities/${name}.yaml`, body);
}

/** `api/index.ts` — re-export the client plus each entity api, sorted. */
export function buildApiIndexFile(ctx: FrontendEmitContext): string {
	const entities = sortEntities(ctx.entities);
	const lines = [
		"export * from './client';",
		...entities.map((e) => `export * from './${e.fileStem}';`),
	];
	return withBanner(SOURCE_DESC_SET, `${lines.join('\n')}\n`);
}

/**
 * Emit `api/client.ts`, `api/<entity>.ts` (sorted), and `api/index.ts` into
 * `<outDir>/api`. Returns written paths.
 */
export function emitApi(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const apiDir = join(outDir, 'api');
	const entities = sortEntities(ctx.entities);
	const written: string[] = [];

	const clientPath = join(apiDir, 'client.ts');
	write(clientPath, buildClientFile(ctx));
	written.push(clientPath);

	for (const entity of entities) {
		const entityPath = join(apiDir, `${entity.fileStem}.ts`);
		write(entityPath, buildEntityApiFile(entity, ctx));
		written.push(entityPath);
	}

	const indexPath = join(apiDir, 'index.ts');
	write(indexPath, buildApiIndexFile(ctx));
	written.push(indexPath);

	return written;
}
