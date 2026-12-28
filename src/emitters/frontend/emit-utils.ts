/**
 * Frontend emitter — banner + file-writing helpers (ADR-038, FE-2).
 *
 * The banner mirrors the house `generatedBanner()` in
 * `src/cli/shared/adapter-emission-generator.ts` — the shape is copied here so
 * the emitter has no dependency on `src/cli/**` (emitters must not import across
 * from the CLI layer).
 */

import { writeRecorded } from '../../utils/written-files.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { entityInputColumns } from '../../derived/tables/entity.js';
import { createPartsOf } from '../../derived/api/parts-in-create.js';
import { deriveProjectApiSurface } from '../../derived/api/project.js';
import type { ProjectApiSurface, YamlRef } from '../../derived/api/types.js';
import { camelCase } from '../../config/file-naming.js';
import { inheritsOf } from '../../schema/inheritance.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { generating } from '../../utils/generated-file.js';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';

const surfaceCache = new WeakMap<FrontendEmitContext, ProjectApiSurface | null>();

/**
 * The project's derived API surface (ADR-046), once per emit. The frontend asks it what the backend generates —
 * a create / update / delete route — instead of re-deciding it: `deriveProjectApiSurface` is the one owner of
 * route and use-case existence (`generate: { writes: false }`, a base with no create route), and the backend's
 * templates print from the same derivation. It is fed the same relation inputs `buildClientGraph` hands REL-1's
 * `buildRelationGraph` (charter I1). `null` for a context built without `definitions` (a registry-only fixture):
 * it has no families and no write switch, so every mutation exists.
 */
export function projectSurface(ctx: FrontendEmitContext): ProjectApiSurface | null {
	if (surfaceCache.has(ctx)) return surfaceCache.get(ctx) ?? null;
	const surface = ctx.definitions
		? deriveProjectApiSurface({
				relations: {
					entities: ctx.project ?? ctx.entities,
					definitions: ctx.definitions,
					junctions: ctx.junctions ?? [],
					tenancyColumn: ctx.config.tenancyColumn,
					tablePrefix: ctx.config.tablePrefix,
				},
			})
		: null;
	surfaceCache.set(ctx, surface);
	return surface;
}

export interface EntityRoutes {
	list: boolean;
	get: boolean;
	create: boolean;
	update: boolean;
	delete: boolean;
	/**
	 * Why each missing route is missing, spelled from the derivation's own `YamlRef` (`http.disabledBy`, `createDisabledBy`,
	 * `changesDisabledBy`, `writesDisabledBy`): `<entity>.<yaml path>` plus its note. Absent for a route that exists.
	 * The api client prints it, so a stub never states a reason the derivation did not give.
	 */
	why: { [R in 'list' | 'get' | 'create' | 'update' | 'delete']?: string };
}

/** `<entity>.<yaml path> (<note>)` — the declaration that caused a derived fact, as the derivation records it. */
function describeRef(ref: YamlRef): string {
	const at = [ref.doc.name, ...ref.path].join('.');
	return ref.note ? `${at} (${ref.note})` : at;
}

/**
 * Which reads and mutations the backend generates for this entity — read from its derived HTTP routes
 * (`apiSurface.http.routes`, the list the backend's controller template prints), because the frontend calls REST
 * routes (`generate: { writes: false }` removes all three; a discriminator base whose every kind has a child removes
 * `create`, RFC-0006 §4.1; `insert_only` removes `update` and `delete`; an `api: false` entity has none, and is not in the frontend set at all). The api client, the hooks, the store and the field capabilities all ask here, so no
 * mutation is emitted for a route that does not exist.
 *
 * A context with no `definitions` (a registry-only fixture) has no families and no write switch, so every mutation
 * exists. A context that HAS definitions but whose surface lacks the entity is a registry / definitions
 * disagreement, and throws: answering "everything exists" there would emit routes the backend does not generate.
 */
export function entityRoutes(entity: EntityRegistryEntry, ctx: FrontendEmitContext): EntityRoutes {
	const project = projectSurface(ctx);
	if (!project) return { list: true, get: true, create: true, update: true, delete: true, why: {} };
	const surface = project.entities[entity.name];
	if (!surface) {
		throw new Error(
			`frontend emit: entity '${entity.name}' is in the registry but has no derived API surface, so which ` +
				'mutations the backend generates for it is unknown. The registry and the definitions disagree.',
		);
	}
	const has = (handler: string): boolean => surface.http.routes.some((r) => r.handler === handler);
	const routes = { list: has('getAll'), get: has('getById'), create: has('create'), update: has('update'), delete: has('remove') };
	// No REST at all (`expose:`, or the commands off) removes every route; `writes: false` the mutations.
	const readsWhy = surface.http.disabledBy;
	const writesWhy = readsWhy ?? surface.writesDisabledBy;
	const changesWhy = readsWhy ?? surface.changesDisabledBy ?? writesWhy;
	const causes = { list: readsWhy, get: readsWhy, create: readsWhy ?? surface.createDisabledBy ?? writesWhy, update: changesWhy, delete: changesWhy };
	const why: EntityRoutes['why'] = {};
	for (const route of ['list', 'get', 'create', 'update', 'delete'] as const) {
		const cause = causes[route];
		if (!routes[route] && cause) why[route] = describeRef(cause);
	}
	return { ...routes, why };
}

/**
 * House `@generated` banner. `sourceDesc` describes the input the file was
 * rendered from (e.g. `entities/opportunity.yaml`, `the entity set`).
 */
export function generatedBanner(sourceDesc: string): string {
	return (
		`// @generated by @pattern-stack/codegen from ${sourceDesc} — DO NOT EDIT.\n` +
		'// Hand edits are overwritten on re-emit. Regenerate with `bun run codegen`.'
	);
}

/**
 * Prefix a file body with the banner and a single blank line. Pure — used by
 * every builder so the banner convention lives in exactly one place.
 */
export function withBanner(sourceDesc: string, body: string): string {
	return `${generatedBanner(sourceDesc)}\n\n${body}`;
}

/** The browser's REST transport, at the root of the generated folder: no entity has a file there. */
export const REQUEST_MODULE = 'request';

/** Takes one built file. Every emit step has one, so the whole tree can be built before any of it is written (`BuiltTree`). */
export type WriteFile = (outPath: string, content: string) => void;

/**
 * Write a file, creating parent directories. Thin wrapper over fs so the emit
 * steps stay declarative (build string → write).
 */
export function writeFile(outPath: string, content: string): void {
	generating(outPath, () => {
		mkdirSync(dirname(outPath), { recursive: true });
		writeRecorded(outPath, content);
	});
}

/**
 * The flat shape a joined-table CHILD speaks over HTTP and on the client (RFC-0006 §3.4, §5): the base's
 * columns and its own. `null` for an entity that does not inherit. The ONE owner of that naming and of "is a child":
 * the api client defines `withBaseType` and `flatInputType`, `entities/<child>.ts` types its hooks with the latter, and
 * `graph/<child>.ts` re-exports the former — each reads the names here, and emit-graph gates on this too.
 *
 * `discriminatorProp` is the base's own discriminator column (`kind`, or whatever the base calls it), which the
 * child's table also carries as a copy: the type omits exactly that one, never a hard-coded `'kind'`.
 */
export interface FlatChild {
	base: EntityRegistryEntry;
	discriminatorProp: string;
	/** `<Child>WithBase` — the backend's `<Child>Flat` on the client. */
	withBaseType: string;
	/** `<Child>FlatInput` — a flat create / update body. */
	flatInputType: string;
}

export function flatChild(entity: EntityRegistryEntry, ctx: FrontendEmitContext): FlatChild | null {
	const def = ctx.definitions?.get(entity.name);
	const decl = def ? inheritsOf(def) : null;
	if (!decl) return null;
	// From the whole project: a child speaks its base's columns over HTTP even when the base itself has no API.
	const base = (ctx.project ?? ctx.entities).find((e) => e.name === decl.base);
	const discriminator = ctx.definitions?.get(decl.base)?.discriminator;
	if (!base || typeof discriminator !== 'string') return null;
	return {
		base,
		discriminatorProp: camelCase(discriminator),
		withBaseType: `${entity.className}WithBase`,
		flatInputType: `${entity.className}FlatInput`,
	};
}

/**
 * A write's body on the client (HTTP-1): the type's name, and the props it takes, which are the ones the create and update
 * DTOs are made from (`entityInputColumns`), and `fields` where the entity has custom fields. A child's create and update are
 * one flat type.
 */
export interface WriteInputs {
	create: { type: string; keys: string[]; lists: PartList[] };
	update: { type: string; keys: string[] };
}

/** A list of parts the create takes beside its own columns (PART-4): under this key, rows of `part` with these keys. */
export interface PartList {
	key: string;
	part: EntityRegistryEntry;
	keys: string[];
}

/** The lists the create's body takes, by the one derivation the DTO prints them from (`createPartsOf`). */
function partListsOf(entity: EntityRegistryEntry, ctx: FrontendEmitContext): PartList[] {
	const set = { definitions: [...ctx.definitions!.values()], tenancyColumn: ctx.config.tenancyColumn };
	return createPartsOf(entity.name, set).map((part) => {
		const found = (ctx.project ?? ctx.entities).find((e) => e.name === part.part);
		if (!found) throw new Error(`[codegen] frontend: '${entity.name}' takes '${part.part}' in its create, which is not in the registry.`);
		// The part's own create, less the owner's key, which the owner gives. Its own parts are no keys of it here.
		return { key: camelCase(part.inverse), part: found, keys: writeInputs(found, ctx)!.create.keys.filter((k) => k !== part.keyProperty) };
	});
}

/** Whether every REST answer of the entity has `fields`, and its create and update take them (FIELDS-2). */
export function hasCustomFields(entity: EntityRegistryEntry, ctx: FrontendEmitContext): boolean {
	return ctx.definitions?.get(entity.name)?.custom_fields !== undefined;
}

/** `null` for an entry with no YAML in the context (a registry-only test fixture). */
export function writeInputs(entity: EntityRegistryEntry, ctx: FrontendEmitContext): WriteInputs | null {
	const definitionOf = (name: string): EntityDefinition => {
		const found = ctx.definitions?.get(name);
		if (!found) throw new Error(`[codegen] frontend: '${entity.name}' reads '${name}', which has no entity YAML in the set.`);
		return found;
	};
	const definition = ctx.definitions?.get(entity.name);
	if (!definition) return null;
	const own = (def: EntityDefinition) =>
		entityInputColumns({ definition: def, definitionOf, tenancyColumn: ctx.config.tenancyColumn }).map((c) => c.prop);
	const flat = flatChild(entity, ctx);
	// A child's write is flat: its base's keys, less the kind, which the route is.
	if (flat) {
		const body = { type: flat.flatInputType, keys: [...own(definitionOf(flat.base.name)).filter((k) => k !== flat.discriminatorProp), ...own(definition)] };
		const lists = partListsOf(entity, ctx);
		// Where the create takes parts it has a type of its own: the update takes none.
		const type = lists.length > 0 ? `${entity.className}FlatCreateInput` : body.type;
		return { create: { ...body, type, lists }, update: body };
	}
	const keys = [...own(definition), ...(hasCustomFields(entity, ctx) ? ['fields'] : [])];
	// A row does not change kind, so a base's update takes none.
	const kind = definition.discriminator ? camelCase(definition.discriminator) : null;
	return {
		create: { type: `${entity.className}CreateInput`, keys, lists: partListsOf(entity, ctx) },
		update: { type: `${entity.className}UpdateInput`, keys: keys.filter((k) => k !== kind) },
	};
}

