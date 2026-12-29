/**
 * Frontend emitter — per-entity hook wiring + entities barrel (ADR-038, FE-3).
 *
 * Ports pts `entity.ts.j2` / `entities_index.ts.j2`. Each entity emits one
 * `entities/<name>.ts` that wires `createEntityHooks` from
 * `@pattern-stack/frontend-patterns` over the entity's collection + api client,
 * plus the destructured per-entity hook re-exports.
 *
 * Adaptations vs pts (recorded in the parent spec):
 *  1. The row type comes from `rows/` (`clientRowTypes`): the feed's row for a live entity, else what is always
 *     there in a collection over REST.
 *  2. `name:` is the SINGULAR entity name, as `config.ts`'s keys are. pts keyed
 *     it by table.
 *  3. No state-machine block (this codegen has no transition concept).
 */

import { join } from 'node:path';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';
import { sortEntities } from './types';
import { resolveSync } from '../../derived/sync/mode';
import { LIVE_MODULE } from './emit-live';
import { clientRowTypes, detailedHasMore, isLive, ROWS_DIR } from './emit-rows';
import { SESSION_HOLDERS_MODULE } from './emit-session-holders';
import { CUSTOM_FIELDS_MODULE } from './emit-custom-fields';
import { entityRoutes, hasCustomFields, withBanner, writeFile, writeInputs, type WriteFile } from './emit-utils';

const SOURCE_DESC_SET = 'the entity set';

/**
 * `entities/<name>.ts` — `createEntityHooks` wiring + destructured re-exports.
 */
export function buildEntityHooksFile(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	const { camelName, className, name, plural, fileStem } = entity;
	// No `useCreate<Class>` for a base whose every kind has a child (RFC-0006 §4.1): its create route does not exist, so
	// `TCreate` is `never` and `useCreate().mutate(...)` cannot be called. A child's create / update take the flat body.
	// The same holds for a write the backend does not generate (`generate: { writes: false }`): `TUpdate` is `never`
	// and its hook is not re-exported. `createEntityHooks` has no type parameter for delete, so the hooks object still
	// carries `useDelete` (the api rejects); only the named re-export goes (RFC-0006 S6 R2).
	const routes = entityRoutes(entity, ctx);
	const inputs = writeInputs(entity, ctx);
	const useCreate = routes.create ? `\tuseCreate: useCreate${className},\n` : '';
	const useUpdate = routes.update ? `\tuseUpdate: useUpdate${className},\n` : '';
	const useDelete = routes.delete ? `\tuseDelete: useDelete${className},\n` : '';
	// Type arguments, trailing defaults dropped (`TCreate` / `TUpdate` default to `Partial<TEntity>`): `never` for a
	// mutation with no route, else what its route takes (`writeInputs`; the default where the context has no YAML).
	const types = clientRowTypes(entity, ctx);
	const live = resolveSync(entity.sync, ctx.config.globalSyncMode).mode === 'electric';
	const createArg = routes.create ? (inputs?.create.type ?? null) : 'never';
	const updateArg = routes.update ? (inputs?.update.type ?? null) : 'never';
	const defaulted = `globalThis.Partial<${types.held}>`;
	const typeArgs = [types.held, ...(updateArg !== null ? [createArg ?? defaulted, updateArg] : createArg !== null ? [createArg] : [])].join(', ');

	const inputTypes = [...new Set([createArg, updateArg])].filter((t) => t !== null && t !== 'never');
	const apiImport = `import { ${[`${camelName}Api`, ...inputTypes.map((t) => `type ${t}`)].join(', ')} } from '../api/${fileStem}';`;

	// The factory has one type for a list and the rows it keeps. A live entity's rows are the feed's, whole; a list route
	// that answers with fewer columns than that is only asked which ids are on the page.
	const cast = live && !types.listIsRow;
	// PART-4: a create that takes parts has its own way through the hooks: the lists aren't the row's (`savedWithParts`).
	const lists = routes.create ? (inputs?.create.lists ?? []) : [];
	const partLines = lists.map(({ key, part }) => {
		const rest = !isLive(part, ctx);
		return `\t\t${key}: { lists: ${part.camelName}Keys.lists()${rest ? `, collection: ${part.camelName}Collection` : ''} },\n`;
	});
	const api =
		lists.length === 0
			? `${camelName}Api`
			: `{ ...${camelName}Api, create: (data: ${createArg}) => savedWithParts(${camelName}Api.create(data), {\n${partLines.join('')}\t}) }`;
	const partImports = lists
		.map(({ part }) => `${isLive(part, ctx) ? '' : `import { ${part.camelName}Collection } from '../collections/${part.fileStem}';\n`}import { ${part.camelName}Keys } from './${part.fileStem}';\n`)
		.join('');
	const apiValue = cast ? `${api} as unknown as EntityApi<${types.held}, ${createArg ?? defaulted}, ${updateArg ?? defaulted}>` : api;
	const config = `{
\tname: '${name}',
\tcollection,
\tapi: ${apiValue},
\tlocalFirst: false,
}`;
	// The factory asks over REST whichever way the entity syncs, so of a live one it knows nothing of the feed.
	const hooks = `ofSession(${camelName}Collection, (collection) => createEntityHooks<${typeArgs}>(${config}))`;

	// Said only where it is so: there is a `get` to ask, and it answers with something a row here lacks.
	const why = live
		? `the feed's: this table's columns and nothing else, which is less than what \`get\` answers with.`
		: `which is less than what \`get\` answers: a list, one record and a write all put rows
 * into one collection, and the hooks hand out what is in it.`;
	const note =
		routes.get && detailedHasMore(entity, ctx)
			? `
 *
 * A row here is \`${types.held}\`, ${why} For all of one record, ask \`${camelName}Api.get(id)\`.`
			: '';
	const form = hasFormHook(entity, ctx);
	const formHook = form
		? `\n/** The fields a workspace has defined for ${name}, for a form. */\nexport const use${className}CustomFields = () => useCustomFields('${plural}');\n`
		: '';
	const body = `import { createEntityHooks, ${cast ? 'type EntityApi, ' : ''}type UseListOptions } from '@pattern-stack/frontend-patterns';
import { ${camelName}Collection } from '../collections/${fileStem}';
${apiImport}
import { ${lists.length > 0 ? 'ofSession, savedWithParts' : 'ofSession'} } from '../${SESSION_HOLDERS_MODULE}';
${partImports}${form ? `import { useCustomFields } from '../${CUSTOM_FIELDS_MODULE}';\n` : ''}${live ? `import { withFeedProblem } from '../${LIVE_MODULE}';\n` : ''}import type { ${types.held} } from '../${ROWS_DIR}/${fileStem}';

/**
 * Typed hooks for ${className}, wired via the framework factory.
 *
 * A write goes over REST, and the hook resolves with the server's answer. On a
 * live entity the rows change when the feed delivers them. To show a change
 * before the server has it, the collection would need a handler for each write,
 * and it has none.${note}
 */
export const ${camelName}Hooks = ${live ? `withFeedProblem('${plural}', ${hooks})` : hooks};

// Per-entity hook re-exports for direct imports.
export const {
\tuseGet: use${className},
${useCreate}${useUpdate}${useDelete}\tkeys: ${camelName}Keys,
} = ${camelName}Hooks;

/** A page of ${plural}. No \`where\`: the list takes no filter and refuses one (filters go to the search). */
export const use${className}List = (options?: globalThis.Omit<UseListOptions<${types.held}>, 'where'>) => ${camelName}Hooks.useList(options);
${formHook}`;
	return withBanner(`entities/${name}.yaml`, body);
}

/** A form's fields and options have a hook where there is a route that answers with them. */
function hasFormHook(entity: EntityRegistryEntry, ctx: FrontendEmitContext): boolean {
	return hasCustomFields(entity, ctx) && entityRoutes(entity, ctx).list;
}

/**
 * `entities/index.ts` — re-export each entity's hooks + the 6 named hooks,
 * sorted by entity name. Mirrors pts `entities_index.ts.j2` (no state-machine
 * line).
 */
export function buildEntitiesIndexFile(ctx: FrontendEmitContext): string {
	const entities = sortEntities(ctx.entities);
	const blocks = entities.map((e) => {
		const { camelName, className, fileStem } = e;
		const routes = entityRoutes(e, ctx);
		const useCreate = routes.create ? `\tuseCreate${className},\n` : '';
		const useUpdate = routes.update ? `\tuseUpdate${className},\n` : '';
		const useDelete = routes.delete ? `\tuseDelete${className},\n` : '';
		const useFields = hasFormHook(e, ctx) ? `\tuse${className}CustomFields,\n` : '';
		return `export {
\t${camelName}Hooks,
\tuse${className}List,
\tuse${className},
${useFields}${useCreate}${useUpdate}${useDelete}\t${camelName}Keys,
} from './${fileStem}';`;
	});
	return withBanner(SOURCE_DESC_SET, `${blocks.join('\n\n')}\n`);
}

/**
 * Emit `entities/<name>.ts` (sorted) + `entities/index.ts` into
 * `<outDir>/entities`. Returns written paths.
 */
export function emitEntities(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const entitiesDir = join(outDir, 'entities');
	const entities = sortEntities(ctx.entities);
	const written: string[] = [];

	for (const entity of entities) {
		const filePath = join(entitiesDir, `${entity.fileStem}.ts`);
		write(filePath, buildEntityHooksFile(entity, ctx));
		written.push(filePath);
	}

	const indexPath = join(entitiesDir, 'index.ts');
	write(indexPath, buildEntitiesIndexFile(ctx));
	written.push(indexPath);

	return written;
}
