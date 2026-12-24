/**
 * `deriveProjectApiSurface` — the whole project's generated API surface (ADR-046, PLAN §4.3).
 *
 * The per-entity derivation for every entity, answering "what `entity new --all` emits", then one link pass over
 * the result:
 *
 * 1. REL-1's own `buildRelationGraph` and `buildIncludeAllowlists`, over the context `loadRelationsEmitContext`
 *    builds — the relation graph is never re-walked from the YAML here (charter I1; the frontend's
 *    `graph-model.ts` is the precedent). The compiled include allowlists are attached as `http.includes`.
 * 2. Every `delegatesTo` (and a service method's `alsoCalls`) is resolved against the target's surface: the delegate
 *    must be a method the target's surface lists, emitted or inherited (D4). A miss is a warning — the command still succeeds, because the
 *    generator emits these files today and the consumer's `tsc` is what fails (Q5).
 * 3. Declarations are paired into `RelationApiSurface`s, and `generates` is indexed from the methods' origins.
 * 4. Junction and `relationship:` definitions are listed under `unmodelled` (#679).
 *
 * CLI-only: it imports the relations emitter and the schema registry, whose module graph does not ship to hygen.
 * Not in `package.json` `files`.
 */

import { existsSync, statSync } from 'node:fs';

import { buildRelationGraph, junctionIdentity, type RelationGraph } from '../../emitters/relations/build-graph.js';
import { buildIncludeAllowlists } from '../../emitters/relations/build-includes.js';
import {
	loadRelationsEmitContext,
	type RelationsConfigInput,
} from '../../emitters/relations/load-context.js';
import type { RelationEdge, RelationsEmitContext } from '../../emitters/relations/types.js';
import type { PatternDeclaringEntity } from '../../patterns/compose.js';
import { resolvePatternComposition } from '../../patterns/resolve-composition.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { discriminatorKindsOf, INHERITS_PATH, inheritanceBaseOf, inheritanceChildrenOf, inheritsOf, inheritsRelationId } from '../../schema/inheritance.js';
import { sqlTableName } from '../../config/table-naming.js';
import { findYamlFiles } from '../../utils/find-yaml-files.js';
import { loadRelationshipFromYaml } from '../../utils/yaml-loader.js';
import { invalidDefinitionError, relationshipFileFailure } from '../../utils/definition-invariant.js';
import {
	deriveEntityApiSurface,
	type EntityApiInput,
	type EntityBlockInput,
	type EntityDefinitionInput,
	type PatternCompositionInput,
} from './entity.js';
import type {
	EntityApiSurface,
	MethodRef,
	Origin,
	ProjectApiSurface,
	RelationApiSurface,
	RepositoryMethod,
	ServiceMethod,
	YamlPath,
} from './types.js';
import { holdsKey } from '../../schema/relationship-kinds.js';
import { partsOf } from '../../schema/parts.js';
import { roleRelationId } from '../../roles/derive.js';

// ============================================================================
// Input
// ============================================================================

export interface ProjectApiContext {
	/** REL-1's emit context — the entity + junction set, from `loadRelationsEmitContext`. */
	relations: RelationsEmitContext;
	/** The project's `relationship:` definitions (`relationships/`), by name, each with its SQL table. Listed under `unmodelled` only. */
	relationships: readonly { name: string; table: string }[];
}

/**
 * Load the whole-set input from a project: REL-1's context through its own loader, plus the `relationship:`
 * definitions. App patterns must already be registered (`loadAppPatternsForCli`), as for every whole-set step.
 * The junctions and relationships directories are the caller's: neither is a `paths.*` key, and this reader
 * carries no default of its own.
 */
export function loadProjectApiContext(
	cwd: string,
	config: RelationsConfigInput | null | undefined,
	dirs: { entitiesDir?: string; junctionsDir: string; relationshipsDir: string },
): ProjectApiContext {
	const { ctx } = loadRelationsEmitContext(cwd, config, {
		entitiesDir: dirs.entitiesDir,
		junctionsDir: dirs.junctionsDir,
	});
	return { relations: ctx, relationships: loadRelationships(dirs.relationshipsDir) };
}

function loadRelationships(dir: string): { name: string; table: string }[] {
	if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
	const found: { name: string; table: string }[] = [];
	for (const file of findYamlFiles(dir)) {
		const result = loadRelationshipFromYaml(file);
		if (result.success) {
			const { name, table } = result.definition.relationship;
			// As its template names it (`templates/relationship/new/prompt.js`): the project's table prefix isn't put in front.
			found.push({ name, table: sqlTableName({ name, table }, '') });
		} else if (relationshipFileFailure(file, false, result)) {
			// The same rule the pre-flight and the barrels use for "a relationship file that failed" (#915).
			throw invalidDefinitionError(result);
		}
	}
	return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The resolved pattern composition, narrowed to what the derivation reads. The composition itself is
 * `resolvePatternComposition` (`src/patterns/resolve-composition.ts`) — the one function hygen's `entity-locals.js`
 * calls too, so the CLI and the generator cannot disagree about an entity's spine or capabilities.
 */
export function patternComposition(entity: PatternDeclaringEntity & { name: string }): PatternCompositionInput {
	const resolved = resolvePatternComposition(entity);
	return {
		patternName: resolved.patternName,
		repositoryBaseClass: resolved.repositoryBaseClass ?? '',
		serviceBaseClass: resolved.serviceBaseClass ?? '',
		repositoryInheritedMethods: resolved.repositoryInheritedMethods,
		serviceInheritedMethods: resolved.serviceInheritedMethods,
		capabilities: resolved.capabilities,
	};
}

// ============================================================================
// The derivation
// ============================================================================

const UNMODELLED_JUNCTION =
	"a junction's own module (repository, service, use cases) is not derived yet — #679 folds `pattern: Junction` " +
	'and `relationship:` into one concept first; its fan-out onto each parent is derived';
const UNMODELLED_RELATIONSHIP =
	"a `relationship:` definition's module is not derived yet — #679 folds `pattern: Junction` and " +
	'`relationship:` into one concept first';

/**
 * Each entity's derivation input over the whole set, in entity-name order: what `deriveEntityApiSurface` reads, and
 * what the class graph (`src/derived/wiring/`) reads beside the surface.
 */
export function projectEntityApiInputs(rel: ProjectApiContext['relations']): EntityApiInput[] {
	const definitions = [...rel.definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	const blocks = new Map<string, EntityBlockInput>(definitions.map((d) => [d.entity.name, d.entity]));
	const entityLookup = (name: string): EntityBlockInput | null => blocks.get(name) ?? null;
	return definitions.map((definition) => {
		const input: EntityDefinitionInput = definition;
		return {
			definition: input,
			junctions: rel.junctions,
			composition: patternComposition(definition.entity),
			inheritanceChildren: inheritanceChildrenOf(definition.entity.name, definitions),
			parts: partsOf(definition.entity.name, definitions),
			inheritanceBase: inheritanceBaseOf(definition, definitions),
			discriminatorKinds: discriminatorKindsOf(definition, definitions),
			entityLookup,
		};
	});
}

export function deriveProjectApiSurface(ctx: ProjectApiContext): ProjectApiSurface {
	const rel = ctx.relations;
	const definitions = [...rel.definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));

	const entities: Record<string, EntityApiSurface> = {};
	for (const input of projectEntityApiInputs(rel)) {
		entities[input.definition.entity.name] = deriveEntityApiSurface(input);
	}

	// ── 1. REL-1's graph and allowlists — the same calls the manifest emitter makes ──
	const graph = buildRelationGraph(rel);
	for (const compiled of buildIncludeAllowlists(rel, graph)) {
		const surface = entities[compiled.entity];
		if (!surface || compiled.routes.length === 0) continue;
		surface.http.includes = compiled.routes.map((r) => ({
			route: r.route,
			maxDepth: r.maxDepth,
			paths: r.paths.map((p) => ({ path: p.path, depth: p.depth })),
		}));
	}

	const junctionNames = new Set(rel.junctions.map((j) => junctionIdentity(j).name));

	return {
		entities,
		relations: relationSurfaces(definitions, graph, entities),
		unmodelled: [
			...rel.junctions.map((j) => ({ name: junctionIdentity(j).name, kind: 'junction' as const, reason: UNMODELLED_JUNCTION })),
			...ctx.relationships.map((r) => ({ name: r.name, kind: 'relationship' as const, reason: UNMODELLED_RELATIONSHIP })),
		].sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind)),
		warnings: delegateWarnings(entities, junctionNames),
	};
}

// ============================================================================
// 2. Delegates
// ============================================================================

/** The declaration a method's origin names, as REL-1 spells an origin: `contact.relationships.account`. */
function originId(origin: Origin): string | undefined {
	if (origin.from !== 'yaml') return undefined;
	const { doc, path: at } = origin.at;
	return doc.kind === 'junction' ? `junction ${doc.name}` : [doc.name, ...at].join('.');
}

function className(surface: EntityApiSurface, layer: MethodRef['layer']): string {
	return layer === 'repository' ? surface.repository.className : surface.service.className;
}

/**
 * Every `delegatesTo` resolved against its target's surface. A delegate into a junction's own service is not
 * checked: the junction module is `unmodelled` (#679), so there is no surface to resolve it against.
 */
export function delegateWarnings(entities: Record<string, EntityApiSurface>, junctionNames: ReadonlySet<string>): string[] {
	const warnings: string[] = [];
	for (const surface of Object.values(entities)) {
		for (const layer of ['repository', 'service'] as const) {
			for (const method of layer === 'repository' ? surface.repository.methods : surface.service.methods) {
				// A service method's other paths (`alsoCalls`, a child's `page`) resolve as its delegate does.
				const calls = [method.delegatesTo, ...('alsoCalls' in method ? (method.alsoCalls ?? []) : [])];
				for (const to of calls) {
					if (!to || junctionNames.has(to.entity)) continue;
					const warning = checkDelegate(surface, layer, method, to, entities[to.entity]);
					if (warning) warnings.push(warning);
				}
			}
		}
	}
	return warnings;
}

export function checkDelegate(
	from: EntityApiSurface,
	layer: MethodRef['layer'],
	method: RepositoryMethod | ServiceMethod,
	to: MethodRef,
	target: EntityApiSurface | undefined,
): string | undefined {
	const site = originId(method.origin) ?? `${from.entity}.${method.name}`;
	const callee = `\`${target ? className(target, to.layer) : to.entity}.${to.method}\``;
	const head = `${site}: \`${className(from, layer)}.${method.name}\` calls ${callee}`;

	const listed = target
		? (to.layer === 'repository' ? target.repository.methods : target.service.methods).find((m) => m.name === to.method)
		: undefined;
	// The delegate exists on the target, emitted or inherited (D4).
	if (!listed) return `${head}, which ${to.entity} does not emit`;
	return undefined;
}

// ============================================================================
// 3. Relations
// ============================================================================

function relationSurfaces(
	definitions: readonly EntityDefinition[],
	graph: RelationGraph,
	entities: Record<string, EntityApiSurface>,
): RelationApiSurface[] {
	// REL-1's edges by origin — a declaration's include keys are the manifest keys it produced.
	const edgesByOrigin = new Map<string, RelationEdge[]>();
	for (const { edges } of graph.tables) {
		for (const edge of edges) {
			const list = edgesByOrigin.get(edge.origin) ?? [];
			list.push(edge);
			edgesByOrigin.set(edge.origin, list);
		}
	}

	// Every method, either layer, by the declaration that won it.
	const generatesById = new Map<string, MethodRef[]>();
	for (const surface of Object.values(entities)) {
		for (const layer of ['repository', 'service'] as const) {
			for (const m of surface[layer].methods) {
				const id = originId(m.origin);
				if (!id) continue;
				const list = generatesById.get(id) ?? [];
				list.push({ entity: surface.entity, layer, method: m.name });
				generatesById.set(id, list);
			}
		}
	}

	const relations: RelationApiSurface[] = [];
	const surfaceOf = (
		id: string,
		from: string,
		to: string,
		kind: RelationApiSurface['kind'],
		/** The key of `from`'s YAML that declares it; null for a junction (its own file). */
		declaredAt: YamlPath | null,
		inverseOf?: string,
	): RelationApiSurface => {
		return {
			id,
			from,
			to,
			kind,
			...(inverseOf ? { inverseOf } : {}),
			...(declaredAt ? { declaredAt: { doc: { kind: 'entity' as const, name: from }, path: declaredAt } } : {}),
			generates: generatesById.get(id) ?? [],
			includeKeys: (edgesByOrigin.get(id) ?? []).map((e) => ({ table: e.sourceTable, key: e.key })),
		};
	};

	// Declared `relationships:` — exactly the ones REL-1 made an edge for (it skips `through:` paths and
	// targets with no YAML, with its own warning).
	const declared = definitions.flatMap((def) =>
		Object.entries(def.relationships ?? {})
			.map(([name, r]) => ({ id: `${def.entity.name}.relationships.${name}`, entity: def.entity.name, name, r }))
			.filter((d) => edgesByOrigin.has(d.id)),
	);
	for (const d of declared) {
		const inverse = pairOf(d, declared);
		relations.push(surfaceOf(d.id, d.entity, d.r.target, d.r.type as RelationApiSurface['kind'], ['relationships', d.name], inverse?.id));
	}

	// Roles (CAP-2). REL-1's graph carries one edge per role (`build-graph.ts`), keyed by the role name, so
	// `includeKeys` is that edge; a `cardinality: one` role's FK finder names the role as its origin.
	for (const def of definitions) {
		for (const [role, r] of Object.entries(def.roles ?? {})) {
			relations.push(surfaceOf(roleRelationId(def.entity.name, role), def.entity.name, r.target, 'role', ['roles', role]));
		}
	}

	// `inherits:` (RFC-0006) — one relation per child, child → base. It is a key of the entity, not an entry of
	// `relationships:`, but REL-1's graph does carry its edge (child → base, `email.inherits` in the golden: the
	// base is a relation, `with: { communication: true }`). `surfaceOf` reads that edge's keys, so `includeKeys` is not
	// empty; the methods that name `<child>.inherits` as their origin are what it generates.
	for (const def of definitions) {
		const decl = inheritsOf(def);
		if (decl) relations.push(surfaceOf(inheritsRelationId(def.entity.name), def.entity.name, decl.base, 'inherits', [...INHERITS_PATH]));
	}

	// Junctions — REL-1's `junction <name>` origin; the fan-out methods on each parent name the junction.
	for (const origin of edgesByOrigin.keys()) {
		if (!origin.startsWith('junction ')) continue;
		const name = origin.slice('junction '.length);
		const edges = edgesByOrigin.get(origin) ?? [];
		const between = edges.find((e) => e.from.through);
		const tableToEntity = new Map(Object.values(entities).map((s) => [s.plural, s.entity]));
		relations.push(
			surfaceOf(
				origin,
				(between && tableToEntity.get(between.sourceTable)) ?? name,
				(between && tableToEntity.get(between.targetTable)) ?? name,
				'junction',
				null,
			),
		);
	}

	return relations.sort((a, b) => a.id.localeCompare(b.id));
}

interface Declared {
	id: string;
	entity: string;
	name: string;
	r: { type: string; target: string; foreign_key: string; inverse?: string };
}

/**
 * The declaration on the other entity this one is the inverse of. An explicit `inverse:` names it; otherwise
 * `A.belongs_to(B, fk)` pairs with `B.has_many | has_one(A, foreign_key: fk)` and back. Only an unambiguous
 * match pairs — two candidates leave both unpaired rather than guessing.
 */
function pairOf(d: Declared, all: readonly Declared[]): Declared | undefined {
	const explicit = d.r.inverse ?? all.find((o) => o.entity === d.r.target && o.r.inverse === d.name && o.r.target === d.entity)?.name;
	if (explicit) return all.find((o) => o.entity === d.r.target && o.name === explicit);
	// One side holds the key (`belongs_to` / `part_of`), the other is its inverse over the same column (`has_many` /
	// `has_one`): the table's `holdsKey` column says which is which.
	const candidates = all.filter(
		(o) =>
			o !== d &&
			o.entity === d.r.target &&
			o.r.target === d.entity &&
			o.r.foreign_key === d.r.foreign_key &&
			holdsKey(d.r) !== holdsKey(o.r),
	);
	return candidates.length === 1 ? candidates[0] : undefined;
}
