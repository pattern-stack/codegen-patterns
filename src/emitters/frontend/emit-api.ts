/**
 * Frontend emitter — REST api client (ADR-038, FE-2).
 *
 * Emits `request.ts` (base fetch transport, over `server.ts`), a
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
import { SERVER_MODULE } from './emit-server';
import { SESSION_MODULE } from './emit-session';
import { REQUEST_MODULE, flatChild, entityRoutes, hasCustomFields, withBanner, writeFile, writeInputs, type WriteFile } from './emit-utils';

const SOURCE_DESC_SET = 'the entity set';

/**
 * The types `request.ts` exports (one is a class), the last two only where an entity has custom fields. A row type of the same name is an
 * entity's, which the root barrel lets win.
 */
export const CLIENT_TYPES = ['DatePaths', 'InputOf', 'ListQuery', 'Page', 'RequestIssue', 'RequestProblem', 'CustomFields', 'CustomFieldsInput'] as const;
type ClientType = (typeof CLIENT_TYPES)[number];

/** A tenant's own fields: which keys there are is in its database, so a type says only what kinds of value there can be. */
const CUSTOM_FIELD_TYPES = `
/**
 * The custom fields of a record, by key. One with no value isn't there. A number is text, a day and a moment too, an option is its key
 * and several are a list of keys.
 */
export type CustomFields = globalThis.Record<string, string | boolean | string[] | undefined>;

/** Custom fields in a write. One left out stays as it is, and \`null\` clears it. */
export type CustomFieldsInput = globalThis.Record<string, string | number | boolean | string[] | null | undefined>;
`;

/**
 * `request.ts` — the base fetch transport. It is at the root and not in `api/`, where an entity called `client` or `request` would
 * be written over it. Where a request goes and who it says is asking are `server.ts`'s.
 */
export function buildClientFile(ctx: FrontendEmitContext): string {
	const body = `import { toServer } from './${SERVER_MODULE}';
import { inThisSession } from './${SESSION_MODULE}';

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
${(ctx.project ?? ctx.entities).some((e) => hasCustomFields(e, ctx)) ? CUSTOM_FIELD_TYPES : ''}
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
 * Turns the text at each path into a \`Date\`, in place. The paths are moments: a day (\`2026-01-31\`) is no moment, so no
 * path names one and it stays its text. A path that isn't in the answer, or ends in null, is left as it is.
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

/** What TanStack DB adds to every row a query of the page's gives. None is a column, and the server refuses a body with one. */
const QUERY_PROPS = ['$synced', '$origin', '$key', '$collectionId'];

/** A write's body without them, for a page that spreads a row it read into one. The keys in \`lists\` hold rows too. */
function columnsOf(body: unknown, lists: readonly string[] = []): unknown {
\tif (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
\tconst own = Object.entries(body).filter(([key]) => !QUERY_PROPS.includes(key));
\treturn Object.fromEntries(own.map(([key, value]) => [key, lists.includes(key) && Array.isArray(value) ? value.map((row) => columnsOf(row)) : value]));
}

/** One thing that is wrong with what was sent: where, as \`lines.0.amount\` (empty for the whole of it), and what. */
export interface RequestIssue {
\tpath: string;
\tcode: string;
\tmessage: string;
}

/**
 * A request that the server refused or failed at. It is an Error, so a hook's \`error\` is one: \`error instanceof RequestProblem\`.
 *
 * \`message\` is what the server said, in words for a page: each issue with its place, or the refusal's own sentence.
 */
export class RequestProblem extends globalThis.Error {
\toverride readonly name = 'RequestProblem';
\t/** What was asked, as \`POST /tasks\`. */
\treadonly request: string;
\treadonly status: number;
\t/** The server's own code, as \`unique_violation\`; null when it gave none. */
\treadonly code: string | null;
\t/** The fields the refusal is about, as the server names them; empty when it names none. */
\treadonly fields: readonly string[];
\t/** What is wrong with what was sent, one by one; empty for any other refusal. */
\treadonly issues: readonly RequestIssue[];

\tconstructor(request: string, status: number, statusText: string, said: unknown) {
\t\tconst { message, code, fields, issues } = (typeof said === 'object' && said !== null ? said : {}) as globalThis.Record<string, unknown>;
\t\tconst found = Array.isArray(issues) ? (issues as RequestIssue[]) : [];
\t\tconst each = found.map((issue) => (issue.path ? \`\${issue.path}: \${issue.message}\` : issue.message)).join('; ');
\t\tsuper(each || (typeof message === 'string' && message) || \`\${request} → \${status} \${statusText}\`.trim());
\t\tthis.request = request;
\t\tthis.status = status;
\t\tthis.code = typeof code === 'string' ? code : null;
\t\tthis.fields = typeof fields === 'string' ? fields.split(',').map((field) => field.trim()) : [];
\t\tthis.issues = found;
\t}
}

/** The problem an answer that isn't a 2xx is. A proxy's may be no JSON. */
export async function problemOf(request: string, answer: globalThis.Response): Promise<RequestProblem> {
\tconst said: unknown = await answer.text().then(globalThis.JSON.parse).catch(() => null);
\treturn new RequestProblem(request, answer.status, answer.statusText, said);
}

/**
 * Base REST transport for \`api\` sync-mode collections and entity api clients.
 * Throws a \`RequestProblem\` on non-2xx; returns parsed JSON with the dates at \`dates\` read, or \`undefined\` when the answer has no body,
 * as a delete's. Once the session has changed, whatever comes of it ends in \`SessionOver\`.
 */
export function request<T>(
\tmethod: string,
\tpath: string,
\tbody?: unknown,
\tdates: DatePaths = [],
\tlists: readonly string[] = [],
): Promise<T> {
\treturn inThisSession()(send<T>(method, path, body, dates, lists));
}

async function send<T>(method: string, path: string, body: unknown, dates: DatePaths, lists: readonly string[]): Promise<T> {
\tconst { url, headers } = toServer(path);
\tconst res = await fetch(url, {
\t\tmethod,
\t\t// An address answers each person with their own rows, and the Back button takes what the browser kept of the last one's.
\t\tcache: 'no-store',
\t\theaders: { 'Content-Type': 'application/json', ...headers },
\t\tbody: body === undefined ? undefined : JSON.stringify(columnsOf(body, lists)),
\t});

\tif (!res.ok) throw await problemOf(\`\${method} \${path}\`, res);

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
	// With custom fields a write takes `fields`. (An entity with a base, or with kinds, can't have them.)
	const custom = hasCustomFields(entity, ctx);
	const readType = (shape: 'Summary' | 'Detailed' | ''): string => {
		if (flat) return flat.withBaseType;
		return `${className}${rows ? shape : ''}`;
	};
	const listType = readType('Summary');
	const getType = readType('Detailed');
	const rowType = readType('');
	const dates = shapeDates(entity, ctx);
	const inputs = writeInputs(entity, ctx);
	const named = rowProps(entity, ctx);
	const unknown = [...(inputs?.create.keys ?? []), ...(inputs?.update.keys ?? [])].filter((k) => named !== null && !named.has(k));
	if (unknown.length > 0) {
		throw new globalThis.Error(`[codegen] frontend: a write of '${name}' takes '${unknown.join("', '")}', which no row of it has.`);
	}
	const inputBody = (row: string, keys: string[]): string => `RuntimeInputOf<${row}, ${keys.length > 0 ? keys.map((k) => `'${k}'`).join(' | ') : 'never'}>`;
	const rowInput = `globalThis.Partial<${className}>`;
	const routes = entityRoutes(entity, ctx);
	const rowDates = dates.row.length > 0 ? ', ROW_DATES' : '';
	// PART-4: a create that takes parts sends rows inside its body, and answers with them.
	const lists = routes.create ? (inputs?.create.lists ?? []) : [];
	const listRows = lists.map((list) => ({
		...list,
		flat: flatChild(list.part, ctx),
		custom: hasCustomFields(list.part, ctx),
		dates: shapeDates(list.part, ctx).row,
	}));
	const rowName = (row: (typeof listRows)[number]): string => row.flat?.withBaseType ?? row.part.className;
	const answered = listRows.map((row) => `${row.key}: ${rowName(row)}[]`);
	const createdType = lists.length > 0 ? `${rowType} & { ${answered.join('; ')} }` : rowType;
	const createPaths = [...dates.row, ...listRows.flatMap((row) => row.dates.map((path) => [row.key, '*', ...path]))];
	const createDates = lists.length === 0 ? rowDates : `${createPaths.length > 0 ? ', CREATE_DATES' : ', undefined'}, [${lists.map((l) => `'${l.key}'`).join(', ')}]`;
	const listFields = listRows.map((row) => {
		const full = row.custom ? `globalThis.Omit<${rowName(row)}, 'fields'> & { fields: RuntimeCustomFieldsInput }` : rowName(row);
		return `\t${row.key}?: ${inputBody(full, row.keys)}[];\n`;
	});
	const withLists = listFields.length > 0 ? ` & {\n${listFields.join('')}}` : '';
	// A part's row type is in `rows/`; a child's flat one is in its client.
	const partImports = listRows
		.map((row) => `import type { ${rowName(row)} } from '${row.flat ? '.' : `../${ROWS_DIR}`}/${row.part.fileStem}';\n`)
		.join('');
	const flatTypes = flat
		? `
/** The backend's \`${className}Flat\`, on the client: the base's columns and the child's own (RFC-0006 §3.4). */
export type ${flat.withBaseType} = globalThis.Omit<${flat.base.className}, '${flat.discriminatorProp}'> & ${className};

/** A flat create / update body: the base's fields and the child's, without the discriminator (the route is the kind). */
export type ${flat.flatInputType} = ${inputBody(flat.withBaseType, inputs!.create.keys)};
${lists.length > 0 ? `\n/** A flat create body, with the parts saved with it. */\nexport type ${inputs!.create.type} = ${flat.flatInputType}${withLists};\n` : ''}`
		: '';
	// The row's `fields` is what is read: a write takes more kinds of value.
	const inputRow = custom ? `globalThis.Omit<${className}, 'fields'> & { fields: RuntimeCustomFieldsInput }` : className;
	const inputTypes =
		flat || inputs === null
			? ''
			: [
					...(routes.create ? [`\n/** A create's body: the columns a caller sets${lists.length > 0 ? ', and the parts saved with it' : ''}. */\nexport type ${inputs.create.type} = ${inputBody(inputRow, inputs.create.keys)}${withLists};\n`] : []),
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
	const listDates = dates.summary.length > 0 ? ', undefined, LIST_DATES' : '';
	const getDates = dates.detailed.length > 0 ? ', undefined, DETAIL_DATES' : '';
	const createMethod = routes.create
		? `\tcreate: (data: ${inputs?.create.type ?? rowInput}): Promise<${createdType}> =>\n\t\trequest<${createdType}>('POST', '/${plural}', data${createDates}),\n\n`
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
\t\tconst own = inThisSession();
\t\tconst all: ${listType}[] = [];
\t\tlet page = 1;
\t\tlet pageCount = 1;
\t\tdo {
\t\t\tconst result = await own(request<RuntimePage<${listType}>>(
\t\t\t\t'GET',
\t\t\t\t\`/${plural}\${toListQueryString({ ...query, page, pageSize: MAX_PAGE_SIZE })}\`,${listDates ? `\n\t\t\t\tundefined,\n\t\t\t\tLIST_DATES,` : ''}
\t\t\t));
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
		constant('ROW_DATES', dates.row, (create && lists.length === 0) || update),
		constant('CREATE_DATES', createPaths, create && lists.length > 0),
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
		...(`${flatTypes}${inputTypes}`.includes('RuntimeCustomFieldsInput') ? [clientType('CustomFieldsInput')] : []),
		clientType('ListQuery'),
		clientType('Page'),
		...(list || get || create || update || del ? ['request'] : []),
		...(list ? ['toListQueryString'] : []),
	];

	const body = `import { ${imports.join(', ')} } from '../${REQUEST_MODULE}';
${list ? `import { inThisSession } from '../${SESSION_MODULE}';\n` : ''}import type { ${own.join(', ')} } from '../${ROWS_DIR}/${entity.fileStem}';
${baseImport}${partImports}${flatTypes}${inputTypes}
${constants ? `\n/** Which parts of each route's answer are dates. */\n${constants}` : ''}export const ${camelName}Api = {
${listMethod}${getMethod}${createMethod}${updateMethod}${deleteMethod}};
`;
	return withBanner(`entities/${name}.yaml`, body);
}

/** `api/index.ts` — re-export the client plus each entity api, sorted. */
export function buildApiIndexFile(ctx: FrontendEmitContext): string {
	const entities = sortEntities(ctx.entities);
	const lines = [
		`export * from '../${REQUEST_MODULE}';`,
		...entities.map((e) => `export * from './${e.fileStem}';`),
	];
	return withBanner(SOURCE_DESC_SET, `${lines.join('\n')}\n`);
}

/**
 * Emit `request.ts`, `api/<entity>.ts` (sorted), and `api/index.ts` into
 * `outDir`. Returns written paths.
 */
export function emitApi(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const apiDir = join(outDir, 'api');
	const entities = sortEntities(ctx.entities);
	const written: string[] = [];

	const requestPath = join(outDir, `${REQUEST_MODULE}.ts`);
	write(requestPath, buildClientFile(ctx));
	written.push(requestPath);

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
