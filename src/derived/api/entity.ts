/**
 * `deriveEntityApiSurface` — one entity's generated API surface, derived once (ADR-046).
 *
 * Pure: everything it reads is in its input, and every input is something `buildBackendLocals` already holds —
 * the entity definition, the junction set, the resolved pattern composition and the cross-entity lookup. It reads
 * no file and resolves no pattern.
 *
 * One input, two spellings: hygen hands it raw YAML, the CLI zod-parsed definitions. The input types below are
 * the narrow structure both satisfy, and every read tolerates a key the schema would have defaulted (`api`
 * absent ⇒ enabled). `src/__tests__/derived/raw-parsed.test.ts` holds the two equal.
 *
 * Hygen-safe: `entity-locals.js` will import this module (ADR-046 Phase B), so it imports only modules that ship
 * in the package's `files`.
 */

import { SUCCESS_STATUS } from '../../../runtime/commands.js';
import { ACTIONS, actionGatingUseCase, type ActionName } from '../../access/actions.js';
import { entityModuleNaming } from '../../config/module-tree.js';
import { junctionName } from '../../config/junction-naming.js';
import { baseOnlyKinds, INHERITS_PATH, inheritsOf, naturalKeyIndexOf, type InheritanceBase, type InheritanceChild } from '../../schema/inheritance.js';
import { deriveRoleRelationships, type RoleDefinition } from '../../roles/derive.js';
import {
	controllerClassName,
	entityClassName,
	finderName,
	fkFinderName,
	idParamName,
	includesConstName,
	junctionAttachName,
	junctionDetachName,
	junctionListName,
	junctionSetPrimaryName,
	operationId,
	FAMILY_METHOD,
	API_READ_METHOD,
	paramName,
	queryUseCaseClassName,
	repositoryClassName,
	routePath,
	searchControllerClassName,
	serviceClassName,
	useCaseClassName,
	useCaseKey,
	commandName,
	procedureName,
	commandsConstName,
	routesFunctionName,
	registerPathsName,
	type JunctionSide,
	WRITE_EVENTS,
	WRITE_METHOD,
	writeEventType,
} from './names.js';
import type {
	EntityApiSurface,
	EntityCommand,
	MethodRef,
	Origin,
	Param,
	CreatePart,
	PartInCreate,
	PublishedEvent,
	ReadOptionsShape,
	RepositoryMethod,
	Route,
	ServiceMethod,
	Shape,
	UseCase,
	YamlPath,
	YamlRef,
} from './types.js';
import { holdsKey } from '../../schema/relationship-kinds.js';
import { camelCase } from '../../config/file-naming.js';
import type { WayIn } from '../../schema/expose.js';
import { commandsDisabledBy, exposure } from './exposure.js';
import type { OwnedPart } from '../../schema/parts.js';
import { versionRelationshipOf } from '../../schema/versions.js';
import { VERSION_OPERATIONS } from './versions.js';

// ============================================================================
// Input — the structure raw YAML and the zod-parsed definition share
// ============================================================================

/** An `entity:` block — this entity's, or another's through `entityLookup`. */
export interface EntityBlockInput {
	name: string;
	plural?: string;
	context?: string;
	expose?: readonly WayIn[];
}

export interface RelationshipInput {
	type: string;
	target: string;
	foreign_key?: string;
	through?: string;
	inverse?: string;
	/** Set on a `belongs_to` a `cardinality: one` role derived (CAP-2). */
	role?: string;
}

/** A `queries:` entry: a by-column finder, or the `name: search` declaration. */
export interface QueryInput {
	by?: readonly string[];
	unique?: boolean;
	select?: readonly string[];
	order?: string;
	via?: string;
	name?: string;
	filters?: readonly string[];
}

export interface EntityDefinitionInput {
	entity: EntityBlockInput;
	relationships?: Readonly<Record<string, RelationshipInput>> | null;
	roles?: Readonly<Record<string, RoleDefinition>> | null;
	queries?: readonly QueryInput[] | null;
	api?: boolean | { enabled?: boolean; includes?: Readonly<Record<string, unknown>> } | null;
	generate?: { writes?: boolean; commands?: boolean; lifecycle_events?: boolean } | null;
	/** Rows are only ever added: `update` and `delete` don't exist (`changesDisabledBy`). */
	insert_only?: boolean;
	/** `inherits:` (RFC-0006) — a bare base name or `{ base, as? }`. */
	inherits?: string | { base: string; as?: string };
	/** The base's kind column (RFC-0006 §1.1). */
	discriminator?: string;
	/** `unique_indexes:` — `natural_key: true` on one entry names the `upsertByNaturalKey` conflict target (§4.2). */
	unique_indexes?: readonly { natural_key?: boolean }[] | null;
	eav?: boolean;
	/** `custom_fields:` (FIELDS-1): fields its tenants add. */
	custom_fields?: unknown;
	/** `defines_custom_fields:` (FIELDS-1): its rows are those fields. */
	defines_custom_fields?: unknown;
	eav_value_table?: boolean;
	/** The definition entity an `eav_value_table: true` entity's values belong to. */
	eav_definition_table?: string | null;
	/** `emits:` (EVT-7) — the event types the entity's writes publish. Absent / `[]`: none. */
	emits?: readonly string[] | null;
}

/** The method that lists the custom fields there are, on the repository and the service (FIELDS-2). */
const CUSTOM_FIELDS_METHOD = 'customFields';

/** The repository's own, which a page and a search ask to match and to sort by custom fields. */
const CUSTOM_FIELDS_SEARCH_METHOD = 'customFieldsSearch';

/**
 * The YAML declaration that turns the write side off — create / update / delete use cases, their routes and
 * their module providers, and the service's own three and its upsert — or `null` when writes are emitted: `generate.writes: false`. A child's `inherits:` is no
 * cause (RFC-0006 §13.2, #875 S5): its flat DTOs extend the base's and its repository's pair write is the write.
 *
 * The ONE owner of this decision — `deriveEntityApiSurface` reads it for the use cases and routes, and the
 * templates read those — so another cause is one edit here.
 */
export function writesDisabledBy(definition: {
	entity: { name: string };
	// Required key (its value may be undefined): a narrowed call that leaves it out does not compile, instead of
	// silently turning writes on.
	generate: EntityDefinitionInput['generate'];
}): YamlPath | null {
	if (definition.generate?.writes === false) return ['generate', 'writes'];
	return null;
}

/**
 * The YAML declaration that turns the service's lifecycle events off (LAYER-3) — `generate.lifecycle_events: false`, the
 * entity's own or its base's — or `null` when a write records them. A child follows its base because its snapshot is the
 * flat row: a credential on the base would be in the child's events. The ONE owner: the service template prints its class
 * field from the surface's `lifecycleEventsDisabledBy`.
 */
export function lifecycleEventsDisabledBy(
	definition: { entity: { name: string }; generate: EntityDefinitionInput['generate'] },
	base: InheritanceBase | null,
): YamlRef | null {
	const at = (name: string): YamlRef => ({ doc: { kind: 'entity', name }, path: ['generate', 'lifecycle_events'] });
	if (definition.generate?.lifecycle_events === false) return at(definition.entity.name);
	if (base !== null && !base.lifecycleEvents) return at(base.name);
	return null;
}

/**
 * The YAML declaration that removes `update` and `delete` (their use cases, routes, commands and mutations) while
 * `create` stays, or `null`: `insert_only: true`. The ONE owner of that decision, as `writesDisabledBy` is of its own.
 */
export function changesDisabledBy(definition: { insert_only: EntityDefinitionInput['insert_only'] }): YamlPath | null {
	return definition.insert_only === true ? ['insert_only'] : null;
}

/**
 * The declaration that removes a base's own `create` — the use case, the `POST` route and its provider — or `null`
 * when it has one (RFC-0006 §4.1, §5, #875 S5). A base's create accepts only base-only kinds, so a base whose every
 * kind has a child table has none: a row of any kind is created through its child's `POST`. The cause is the
 * `discriminator:`, with the kinds it admits named in the note.
 *
 * `kinds` is required, not defaulted: an unknown list (`null`) on a base is an error, not "every kind is base-only".
 * A non-base, or a base with no child at all, always has a create. Writes being off (`writesDisabledBy`) removes it
 * too, but that is the caller's: this answers only the family question.
 */
export function createDisabledBy(
	definition: { discriminator?: string },
	inheritanceChildren: readonly InheritanceChild[],
	kinds: readonly string[] | null,
): YamlPath | null {
	if (typeof definition.discriminator !== 'string' || inheritanceChildren.length === 0) return null;
	// `== null`: a JS caller (entity-locals.js) that omits the key gets the named error, not a TypeError.
	if (kinds == null) {
		throw new Error(
			`[codegen] discriminator '${definition.discriminator}': its kinds are unknown, so whether the base has a create cannot be decided.`,
		);
	}
	return baseOnlyKinds(kinds, inheritanceChildren.map((c) => c.as)).length === 0 ? ['discriminator'] : null;
}

/**
 * A `roles:` block merged into `relationships` (CAP-2: a `cardinality: one` role IS a belongs_to), exactly as
 * `prompt.js` merges it, so a definition that arrives already merged comes out the same.
 */
function mergedRelationships(definition: EntityDefinitionInput): Record<string, RelationshipInput> {
	return {
		...(definition.relationships ?? {}),
		...deriveRoleRelationships(definition.roles ?? undefined),
	};
}

/** The repository kinds the service forwards verbatim (RFC-0006 S3). */
function isFamilyReadKind(kind: RepositoryMethod['kind']): kind is 'with_base' | 'list_flat' | 'count_flat' | 'all_kinds' | 'kind_by_id' | 'list_kind' | 'count_kind' | 'orphans' {
	return (
		kind === 'with_base' ||
		kind === 'list_flat' ||
		kind === 'count_flat' ||
		kind === 'all_kinds' ||
		kind === 'kind_by_id' ||
		kind === 'list_kind' ||
		kind === 'count_kind' ||
		kind === 'orphans'
	);
}

/**
 * Can this entity's repository name a `with` — is there a typed include? REL-2 (#587) §2.5: yes when its table
 * carries an edge in the relations manifest. Four things put one there: a direct relationship of its own
 * (`through:` ones emit no edge), a child's `inherits:` (its base edge), a base's children (one edge per
 * child table, RFC-0006 §3.1), and an owner's parts (the `part_of` inverse, ADR-048 §2) — the last two are edges
 * its own YAML does not declare, so a family member or an owner has a typed include whatever it writes under
 * `relationships:`.
 *
 * A fifth is a role (CAP-2): REL-1 emits one edge per role, keyed by the role name (`build-graph.ts`). A
 * `cardinality: one` role is a belongs_to, so `mergedRelationships` holds it; a `cardinality: many` role is its
 * junction hop, counted here by itself.
 *
 * The ONE owner: `deriveEntityApiSurface` reads it for `typedInclude` and every read's `readOptions`, and the
 * include-allowlist gate (`build-includes.ts`) for "would this allowlist ever be reached".
 */
export function hasTypedInclude(
	definition: EntityDefinitionInput,
	inheritanceChildren: readonly InheritanceChild[],
	parts: readonly OwnedPart[],
): boolean {
	return (
		Object.values(mergedRelationships(definition)).some((rel) => !rel.through) ||
		Object.values(definition.roles ?? {}).some((role) => role.cardinality === 'many') ||
		inheritsOf(definition) !== null ||
		inheritanceChildren.length > 0 ||
		parts.length > 0
	);
}

/**
 * Which half of the family read surface this entity carries (RFC-0006 §3, #875): a child (it `inherits:`) gets the
 * flat reads through its base; a base gets the cross-kind reads only when it has at least one child table — a base
 * with none has every kind base-only and its discriminator is just an enum.
 */
export function familyReadSurface(
	definition: EntityDefinitionInput,
	inheritanceChildren: readonly InheritanceChild[],
): { child: boolean; crossKind: boolean } {
	return {
		child: inheritsOf(definition) !== null,
		crossKind: typeof definition.discriminator === 'string' && inheritanceChildren.length > 0,
	};
}

/**
 * The write half of the family surface (RFC-0006 §4, #875 S4) and the natural-key upsert — which methods exist, and
 * which declaration causes each:
 *
 * - `pairWrite` — a child (`inherits:`): `create` / `update` / `delete` in its repository override the inherited ones,
 *   because the inherited `create` would insert a row with no base row. Its service's take the same flat input.
 * - `upsert` — `upsertByNaturalKey`. `'own'`: the entity declares `natural_key: true` on a `unique_indexes` entry.
 *   `'through_base'`: a child whose base declares one (R11: a child declares none of its own). A child whose base
 *   declares none has no upsert — there is no base conflict target to write through.
 * - `kindGuardUpdate` — any base (`discriminator:`): its repository's `update` refuses a `kind` key, whether or not a
 *   kind has a child table (the discriminator is immutable either way).
 * - `kindGuardCreate` — a base with at least one child table: its repository's `create` and `upsertByNaturalKey` refuse a
 *   kind that has one (`KindRequiresChildError`). The repository is the one owner, beside `KindImmutableError`; the service
 *   forwards and keeps no copy (D16).
 *
 * The ONE owner: its readers are `deriveEntityApiSurface` (the methods) and `family-reads.test.ts`; the templates
 * read the methods, not this. `inheritanceBase` is required, not defaulted: an absent base would read as "no upsert through it" and
 * silently drop a child's.
 */
export function familyWriteSurface(
	definition: EntityDefinitionInput,
	inheritanceChildren: readonly InheritanceChild[],
	inheritanceBase: InheritanceBase | null,
): {
	pairWrite: boolean;
	upsert: 'own' | 'through_base' | null;
	kindGuardUpdate: boolean;
	kindGuardCreate: boolean;
} {
	const isChild = inheritsOf(definition) !== null;
	let upsert: 'own' | 'through_base' | null = null;
	if (isChild) {
		if (inheritanceBase !== null && inheritanceBase.naturalKeyIndex >= 0) upsert = 'through_base';
	} else if (naturalKeyIndexOf(definition) >= 0) {
		upsert = 'own';
	}
	const hasDiscriminator = typeof definition.discriminator === 'string';
	return {
		pairWrite: isChild,
		upsert,
		kindGuardUpdate: hasDiscriminator,
		kindGuardCreate: hasDiscriminator && inheritanceChildren.length > 0,
	};
}

/** A junction YAML (`pattern: Junction`). */
export interface JunctionInput {
	between: readonly string[];
	expose_on_parent?: { left?: boolean; right?: boolean } | null;
	is_primary?: boolean;
}

/** What `resolvePatternComposition` (`entity-locals.js`) returns — passed in, never re-resolved here. */
export interface PatternCompositionInput {
	patternName: string;
	repositoryBaseClass: string;
	serviceBaseClass: string;
	/** Comma-separated method lists, as the pattern declares them. */
	repositoryInheritedMethods: readonly string[];
	serviceInheritedMethods: readonly string[];
	/** The reads the service has from the library's own bases (`resolve-composition.ts`), each gated by `read`. */
	libraryServiceReads: readonly string[];
	capabilities: readonly { name: string; forwarderMethods?: readonly { name: string; action: ActionName }[] }[];
}

export interface EntityApiInput {
	/** The entity's definition. A `roles:` block is merged into `relationships` here (idempotently). */
	definition: EntityDefinitionInput;
	/**
	 * Whether an update or a delete of this base also asks for the permission of the row's kind (`requirementsFor().kindsAsked`,
	 * ACCESS-2c-2), so its repository says which kind a row is.
	 */
	asksRowKind: boolean;
	/** Every junction in the project; the ones naming this entity in `between:` fan out onto it. */
	junctions: readonly JunctionInput[];
	composition: PatternCompositionInput;
	/**
	 * The entities that `inherits:` THIS one, across the whole set (`inheritanceChildrenOf`). Required, not
	 * defaulted: an absent list would read as "no family" and silently drop a base's cross-kind reads.
	 */
	inheritanceChildren: readonly InheritanceChild[];
	/**
	 * This entity's place in its owner's create (`inOwnersCreate`, PART-4), `null` when it is no part. Required, not
	 * defaulted: left out, a part would have no `createWithOwner`.
	 */
	inOwnersCreate: PartInCreate | null;
	/**
	 * The parts this entity's create takes (`createPartsOf`, PART-4). Required, not defaulted: left out, the body would
	 * take none.
	 */
	createParts: readonly PartInCreate[];
	/**
	 * The entities that are `part_of` THIS one, across the whole set (`partsOf`, ADR-048 §2). Required, not defaulted:
	 * an absent list would read as "no parts" and drop the owner's typed include.
	 */
	parts: readonly OwnedPart[];
	/** The base this entity inherits, with whether that base declares a natural key — `null` for a non-child. */
	inheritanceBase: InheritanceBase | null;
	/**
	 * The kinds this entity's `discriminator:` admits (`discriminatorKindsOf`) — `null` for a non-base. Required, not
	 * defaulted: an unknown list on a base is an error (`createDisabledBy`), never "every kind is base-only".
	 */
	discriminatorKinds: readonly string[] | null;
	/** Another entity's `entity:` block, by name (NAME-0) — `null` when it has no YAML. */
	entityLookup: (name: string) => EntityBlockInput | null;
}

// ============================================================================
// Helpers
// ============================================================================

function splitMethodList(lines: readonly string[]): string[] {
	return lines.flatMap((line) =>
		line
			.split(',')
			.map((m) => m.trim())
			.filter(Boolean),
	);
}

function pluralOf(block: EntityBlockInput): string {
	return entityModuleNaming(block, '').plural;
}

// ============================================================================
// The derivation
// ============================================================================

export function deriveEntityApiSurface(input: EntityApiInput): EntityApiSurface {
	const { definition, composition } = input;
	const entityName = definition.entity.name;
	const plural = pluralOf(definition.entity);

	const ref = (path: YamlPath): YamlRef => ({ doc: { kind: 'entity', name: entityName }, path });
	const fromYaml = (path: YamlPath, shadows: YamlRef[] = []): Origin =>
		shadows.length > 0 ? { from: 'yaml', at: ref(path), shadows } : { from: 'yaml', at: ref(path) };
	const BASE: Origin = { from: 'base' };
	const repoRef = (entity: string, method: string): MethodRef => ({ entity, layer: 'repository', method });
	const serviceRef = (entity: string, method: string): MethodRef => ({ entity, layer: 'service', method });

	// CAP-2 — a `cardinality: one` role IS a belongs_to. Merged exactly as prompt.js merges it, so a definition
	// that arrives already merged comes out the same.
	const relationships = mergedRelationships(definition);
	const relPath = (name: string, rel: RelationshipInput): YamlPath =>
		rel.role ? ['roles', rel.role] : ['relationships', name];

	// REL-2 §2.5 — a `with` exists only when this entity's own table carries an edge (its own, or its family's).
	const typedInclude = hasTypedInclude(definition, input.inheritanceChildren, input.parts);
	const readOptions: ReadOptionsShape = typedInclude ? 'columns+with' : 'columns';

	const belongsTo = Object.entries(relationships)
		.filter(([, rel]) => holdsKey(rel))
		.map(([name, rel]) => ({ name, rel, foreignKey: rel.foreign_key ?? '', path: relPath(name, rel) }));

	// ── queries: ───────────────────────────────────────────────────────────
	const queries = (definition.queries ?? []).map((q, index) => ({ q, index }));
	const finders = findersOf(definition);
	const searchQuery = queries.find(({ q }) => q != null && q.name === 'search');
	const hasCustomFields = definition.custom_fields !== undefined;
	const declaresSearch = searchQuery !== undefined && (searchQuery.q.filters ?? []).length > 0;
	/**
	 * What gives the entity its search: the YAML's own, or its custom fields, each of which is a filter (FIELDS-2). `null`: it
	 * has none.
	 */
	const searchOrigin = declaresSearch ? fromYaml(['queries', searchQuery.index]) : hasCustomFields ? fromYaml(['custom_fields']) : null;

	// ── The queries: × belongs_to precedence (repository) ───────────────────
	// A plain, non-unique finder whose name an FK finder also takes loses to the FK finder (it takes `opts`, a
	// superset). A unique / via: / select: finder is the more specific intent and wins over the FK finder.
	const fkNames = new Set(belongsTo.map((b) => fkFinderName(b.foreignKey)));
	const winningFinderNames = new Set(finders.filter((f) => f.unique || f.projection).map((f) => f.name));
	const finderLosesToFk = (f: Finder) => fkNames.has(f.name) && isPlainFinder(f);

	const finderParams = (by: readonly string[]): Param[] => by.map((field) => ({ name: paramName(field), field }));
	const finderReturns = (f: Finder): Shape =>
		f.unique ? 'one' : f.select.length > 0 ? 'projection' : 'many';

	const repository: RepositoryMethod[] = [
		{
			name: 'findById',
			kind: 'find_by_id',
			emitted: true,
			params: [{ name: 'id' }, { name: 'opts' }],
			returns: 'one',
			readOptions,
			origin: BASE,
		},
		{
			name: 'findByIds',
			kind: 'find_by_ids',
			emitted: true,
			params: [{ name: 'ids' }, { name: 'opts' }],
			returns: 'many',
			readOptions,
			origin: BASE,
		},
		{ name: 'list', kind: 'list', emitted: true, params: [{ name: 'query' }], returns: 'many', readOptions, origin: BASE },
		{ name: 'count', kind: 'count', emitted: true, params: [{ name: 'where' }], returns: 'count', readOptions: 'none', origin: BASE },
	];

	// ── The family reads (RFC-0006 §3, #875) ────────────────────────────────
	const family = familyReadSurface(definition, input.inheritanceChildren);
	const inheritsOrigin = fromYaml([...INHERITS_PATH]);
	// A base's cross-kind reads are caused by its `discriminator:`; the children that make them exist are named.
	const discriminatorOrigin: Origin = {
		from: 'yaml',
		at: {
			...ref(['discriminator']),
			note: `kinds with a child table: ${input.inheritanceChildren.map((c) => c.as).join(', ')}`,
		},
	};
	if (family.child) {
		const baseOf = inheritsOf(definition)!.base;
		repository.push(
			{
				name: FAMILY_METHOD.findWithBase,
				kind: 'with_base',
				emitted: true,
				params: [{ name: 'id' }, { name: 'opts' }],
				returns: 'one',
				readOptions: 'columns+with',
				origin: inheritsOrigin,
			},
			{
				name: FAMILY_METHOD.findManyWithBase,
				kind: 'with_base',
				emitted: true,
				params: [{ name: 'ids' }, { name: 'opts' }],
				returns: 'many',
				readOptions: 'columns+with',
				origin: inheritsOrigin,
			},
			// S5 — what the HTTP list reads: this kind's rows over the base's, flat, filtered and sorted on the base's columns.
			{
				name: FAMILY_METHOD.listFlat,
				kind: 'list_flat',
				delegatesTo: repoRef(baseOf, FAMILY_METHOD.listKind),
				emitted: true,
				params: [{ name: 'query' }, { name: 'opts' }],
				returns: 'many',
				readOptions: 'with',
				origin: inheritsOrigin,
			},
			{
				name: FAMILY_METHOD.countFlat,
				kind: 'count_flat',
				delegatesTo: repoRef(baseOf, FAMILY_METHOD.countKind),
				emitted: true,
				params: [{ name: 'where' }],
				returns: 'count',
				readOptions: 'none',
				origin: inheritsOrigin,
			},
		);
	}
	if (family.crossKind) {
		repository.push(
			{ name: FAMILY_METHOD.findAllKinds, kind: 'all_kinds', emitted: true, params: [{ name: 'query' }], returns: 'many', readOptions: 'none', origin: discriminatorOrigin },
			{ name: FAMILY_METHOD.findKindById, kind: 'kind_by_id', emitted: true, params: [{ name: 'id' }], returns: 'one', readOptions: 'none', origin: discriminatorOrigin },
			{ name: FAMILY_METHOD.listKind, kind: 'list_kind', emitted: true, params: [{ name: 'kind' }, { name: 'query' }, { name: 'childWith' }], returns: 'many', readOptions: 'none', origin: discriminatorOrigin },
			{ name: FAMILY_METHOD.countKind, kind: 'count_kind', emitted: true, params: [{ name: 'kind' }, { name: 'where' }], returns: 'count', readOptions: 'none', origin: discriminatorOrigin },
			{ name: FAMILY_METHOD.findOrphans, kind: 'orphans', emitted: true, params: [{ name: 'opts' }], returns: 'many', readOptions: 'none', origin: discriminatorOrigin },
		);
	}

	// ── Which writes exist ──────────────────────────────────────────────────
	// The service's methods, the use cases and the routes all read these three.
	const writesOff = writesDisabledBy({ entity: definition.entity, generate: definition.generate });
	const generateWrites = writesOff === null;
	// A base whose every kind has a child table has no create of its own (RFC-0006 §4.1, S5).
	const createOff = generateWrites ? createDisabledBy(definition, input.inheritanceChildren, input.discriminatorKinds) : null;
	const generateCreate = generateWrites && createOff === null;
	const changesOff = generateWrites ? changesDisabledBy({ insert_only: definition.insert_only }) : null;
	const generateChanges = generateWrites && changesOff === null;

	if (family.crossKind && generateChanges && input.asksRowKind) {
		repository.push({
			name: FAMILY_METHOD.kindOf,
			kind: 'kind_of',
			emitted: true,
			params: [{ name: 'id' }, { name: 'tx' }],
			returns: 'one',
			readOptions: 'none',
			origin: discriminatorOrigin,
		});
	}

	// ── The write half (RFC-0006 §4, #875 S4) ───────────────────────────────
	const writeFamily = familyWriteSurface(definition, input.inheritanceChildren, input.inheritanceBase);
	const naturalKeyOrigin = (): Origin => {
		if (writeFamily.upsert === 'through_base' && input.inheritanceBase !== null) {
			return {
				from: 'yaml',
				at: {
					doc: { kind: 'entity', name: input.inheritanceBase.name },
					path: ['unique_indexes', input.inheritanceBase.naturalKeyIndex, 'natural_key'],
					note: `${input.inheritanceBase.name}'s natural key, through ${entityName}'s inherits`,
				},
			};
		}
		return fromYaml(['unique_indexes', naturalKeyIndexOf(definition), 'natural_key']);
	};
	if (writeFamily.pairWrite) {
		repository.push(
			{ name: FAMILY_METHOD.create, kind: 'pair_create', emitted: true, params: [{ name: 'input' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: inheritsOrigin },
			{ name: FAMILY_METHOD.update, kind: 'pair_update', emitted: true, params: [{ name: 'id' }, { name: 'patch' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: inheritsOrigin },
			{ name: FAMILY_METHOD.delete, kind: 'pair_delete', emitted: true, params: [{ name: 'id' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: inheritsOrigin },
			{ name: FAMILY_METHOD.restore, kind: 'pair_restore', emitted: true, params: [{ name: 'id' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: inheritsOrigin },
			{ name: FAMILY_METHOD.findForWrite, kind: 'find_for_write', emitted: true, params: [{ name: 'id' }, { name: 'patch' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: inheritsOrigin },
		);
	}
	if (hasCustomFields) {
		const fieldsOrigin = fromYaml(['custom_fields']);
		repository.push(
			{ name: FAMILY_METHOD.create, kind: 'fields_create', emitted: true, params: [{ name: 'input' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: fieldsOrigin },
			{ name: FAMILY_METHOD.update, kind: 'fields_update', emitted: true, params: [{ name: 'id' }, { name: 'patch' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: fieldsOrigin },
			{ name: FAMILY_METHOD.findForWrite, kind: 'fields_find_for_write', emitted: true, params: [{ name: 'id' }, { name: 'patch' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: fieldsOrigin },
			{ name: CUSTOM_FIELDS_METHOD, kind: 'fields_describe', emitted: true, params: [], returns: 'many', readOptions: 'none', origin: fieldsOrigin },
			{ name: CUSTOM_FIELDS_SEARCH_METHOD, kind: 'fields_search', emitted: true, params: [{ name: 'asked' }], returns: 'none', readOptions: 'none', origin: fieldsOrigin },
		);
	}
	if (definition.defines_custom_fields !== undefined && definition.custom_fields === undefined) {
		repository.push({ name: FAMILY_METHOD.update, kind: 'definition_update', emitted: true, params: [{ name: 'id' }, { name: 'patch' }, { name: 'tx' }], returns: 'one', readOptions: 'none', origin: fromYaml(['defines_custom_fields']) });
	}
	if (writeFamily.kindGuardUpdate) {
		repository.push({
			name: FAMILY_METHOD.update,
			kind: 'kind_guard',
			emitted: true,
			params: [{ name: 'id' }, { name: 'input' }, { name: 'tx' }],
			returns: 'one',
			readOptions: 'none',
			origin: fromYaml(['discriminator']),
		});
	}
	if (writeFamily.kindGuardCreate) {
		// `create` itself is BaseRepository's — the guard overrides it, and a child's own pair write passes `via`.
		repository.push({
			name: FAMILY_METHOD.create,
			kind: 'create_guard',
			emitted: true,
			params: [{ name: 'input' }, { name: 'tx' }, { name: 'via' }],
			returns: 'one',
			readOptions: 'none',
			origin: fromYaml(['discriminator']),
		});
	}
	if (writeFamily.upsert !== null) {
		repository.push({
			name: FAMILY_METHOD.upsertByNaturalKey,
			kind: writeFamily.upsert === 'own' ? 'upsert_own' : 'upsert_through_base',
			emitted: true,
			params: writeFamily.upsert === 'own' && writeFamily.kindGuardCreate ? [{ name: 'input' }, { name: 'tx' }, { name: 'via' }] : [{ name: 'input' }, { name: 'tx' }],
			returns: 'one',
			readOptions: 'none',
			origin: naturalKeyOrigin(),
		});
	}

	// ── The operations on a version (`version_of`, VERSION-1) ───────────────
	const version = versionRelationshipOf({ relationships });
	const versionOrigin = version === null ? null : fromYaml(['relationships', version.name]);
	const versionOperations = versionOrigin === null ? [] : VERSION_OPERATIONS;
	for (const op of versionOperations) {
		repository.push({
			name: op.name,
			kind: 'version_operation',
			emitted: true,
			params: [{ name: 'id' }, { name: 'tx' }],
			returns: op.returns,
			readOptions: 'none',
			origin: versionOrigin!,
		});
	}

	for (const f of finders) {
		if (finderLosesToFk(f)) continue;
		const shadows = belongsTo.filter((b) => fkFinderName(b.foreignKey) === f.name).map((b) => ref(b.path));
		const method: RepositoryMethod = {
			name: f.name,
			kind: f.projection ? 'finder_projection' : 'finder',
			emitted: true,
			params: f.projection ? finderParams(f.by) : [...finderParams(f.by), { name: 'opts' }],
			returns: finderReturns(f),
			readOptions: f.projection ? 'none' : readOptions,
			origin: fromYaml(['queries', f.index], shadows),
		};
		if (f.unique) method.unique = true;
		const order = parseOrder(f.q.order);
		if (order) method.order = order;
		repository.push(method);
	}

	for (const b of belongsTo) {
		const name = fkFinderName(b.foreignKey);
		if (winningFinderNames.has(name)) continue;
		const shadowed = finders.filter((f) => f.name === name && finderLosesToFk(f));
		const method: RepositoryMethod = {
			name,
			kind: 'fk_finder',
			emitted: true,
			params: [{ name: 'id', field: b.foreignKey }, { name: 'opts' }],
			returns: 'many',
			readOptions,
			limit: true,
			origin: fromYaml(b.path, shadowed.map((f) => ref(['queries', f.index]))),
		};
		// The query it takes the name of says what order the rows come in.
		const order = parseOrder(shadowed[0]?.q.order);
		if (order) method.order = order;
		repository.push(method);
	}

	if (definition.eav_value_table === true) {
		repository.push({
			name: 'upsertCurrentValues',
			kind: 'eav_upsert',
			emitted: true,
			params: [{ name: 'inputs' }, { name: 'tx' }],
			returns: 'many',
			readOptions: 'none',
			origin: fromYaml(['eav_value_table']),
		});
	}

	const emittedRepository = new Set(repository.map((m) => m.name));
	for (const name of splitMethodList(composition.repositoryInheritedMethods)) {
		if (emittedRepository.has(name)) continue;
		emittedRepository.add(name);
		repository.push(inherited(name, { from: 'pattern', pattern: composition.patternName }));
	}
	// A capability's forwarded methods live on its repository mixin (ADR-041).
	for (const cap of composition.capabilities) {
		for (const { name } of cap.forwarderMethods ?? []) {
			if (emittedRepository.has(name)) continue;
			emittedRepository.add(name);
			repository.push(inherited(name, { from: 'capability', capability: cap.name }));
		}
	}

	// ── Service ─────────────────────────────────────────────────────────────
	const onlyAdds = changesDisabledBy({ insert_only: definition.insert_only }) !== null;
	const service: ServiceMethod[] = [
		{
			name: 'findById',
			kind: 'read',
			emitted: true,
			params: [{ name: 'id' }, { name: 'opts' }],
			returns: 'one',
			delegatesTo: repoRef(entityName, 'findById'),
			origin: BASE,
		},
		{
			name: 'findByIds',
			kind: 'read',
			emitted: true,
			params: [{ name: 'ids' }, { name: 'opts' }],
			returns: 'many',
			delegatesTo: repoRef(entityName, 'findByIds'),
			origin: BASE,
		},
		{
			name: 'list',
			kind: 'read',
			emitted: true,
			params: [{ name: 'listOptions' }],
			returns: 'many',
			delegatesTo: repoRef(entityName, 'list'),
			origin: BASE,
		},
	];

	// The family reads, forwarded verbatim — right after the core reads, as the repository has them (same names, same params, the repository's result).
	for (const m of repository) {
		if (!isFamilyReadKind(m.kind)) continue;
		service.push({
			name: m.name,
			kind: m.kind,
			emitted: true,
			params: m.params,
			returns: m.returns,
			delegatesTo: repoRef(entityName, m.name),
			origin: m.origin,
		});
	}

	// The entity's writes (LAYER-3b): declared when it has them, over `BaseService`'s bodies, which are not public. A
	// base's create guard is the repository's.
	const writeOrigin = writeFamily.pairWrite ? inheritsOrigin : BASE;
	if (generateCreate) {
		service.push({ name: WRITE_METHOD.create, kind: 'create', emitted: true, params: [{ name: 'input' }, { name: 'tx' }], returns: 'one', delegatesTo: repoRef(entityName, FAMILY_METHOD.create), origin: writeOrigin });
	}
	if (generateChanges) {
		service.push(
			// `options`: custom fields are saved beside the row, and its update use case says when (HTTP-1). Both templates read it here.
			{ name: WRITE_METHOD.update, kind: 'update', emitted: true, params: [{ name: 'id' }, { name: 'patch' }, { name: 'tx' }, ...(definition.eav === true ? [{ name: 'options' }] : [])], returns: 'one', delegatesTo: repoRef(entityName, FAMILY_METHOD.update), origin: writeOrigin },
			{ name: WRITE_METHOD.delete, kind: 'delete', emitted: true, params: [{ name: 'id' }, { name: 'tx' }], returns: 'none', delegatesTo: repoRef(entityName, FAMILY_METHOD.delete), origin: writeOrigin },
		);
	}
	// An upsert may add a row, so the service has it only when it has `create`. The repository's stays.
	if (writeFamily.upsert !== null && generateCreate) {
		service.push({
			name: FAMILY_METHOD.upsertByNaturalKey,
			// Rows that are only ever added have an upsert that changes none, so it isn't the one `update` gates.
			kind: onlyAdds ? 'upsert_add' : writeFamily.upsert === 'own' ? 'upsert_own' : 'upsert_through_base',
			emitted: true,
			params: [{ name: 'input' }, { name: 'tx' }],
			returns: 'one',
			delegatesTo: repoRef(entityName, FAMILY_METHOD.upsertByNaturalKey),
			origin: naturalKeyOrigin(),
		});
	}

	// PART-4: a part some way in takes in its owner's create. It adds a row, so the permission is `create`'s, asked as
	// creating the owner asks it (`ACTIONS`).
	const inOwners = input.inOwnersCreate;
	if (inOwners !== null && inOwners.inBody) {
		const origin = fromYaml(['relationships', inOwners.relationship]);
		service.push(
			{ name: 'createWithOwner', kind: 'create_with_owner', emitted: true, params: [{ name: 'owner' }, { name: 'input' }, { name: 'tx' }], returns: 'one', delegatesTo: repoRef(entityName, FAMILY_METHOD.create), origin },
			{ name: 'requireCreateWithOwner', kind: 'create_with_owner_ask', emitted: true, params: [], returns: 'none', origin },
		);
	}

	// `generate: { writes: false }` closes a version's operations to every caller of the service, as it closes the write
	// use cases: an engine with work to do between them calls the repository's (VERSION-1).
	if (generateWrites) {
		for (const op of versionOperations) {
			service.push({
				name: op.name,
				kind: 'version_operation',
				emitted: true,
				params: [{ name: 'id' }, { name: 'tx' }],
				// A swap's caller asked for one version: that is what it gets back, and both are announced.
				returns: 'one',
				delegatesTo: repoRef(entityName, op.name),
				origin: versionOrigin!,
			});
		}
	}
	// ── The entity's API reads (LAYER-2, ADR-049) ──
	// What the find-by-id, list and search routes and commands read, with the defaults and the not-found that used to
	// live in the read use cases: `get` reads one row (`detailed`; a child flat, through its base row) and throws when
	// it is missing; `page` reads a page (`summary`; a child's two roots) with its count; `search` ANDs the declared
	// filters into a `where` and pages through `page`. Each calls its own repository. The plain forwarders above stay
	// as they are: no options → the plain row, a missing one → null (READ-1 §2.3).
	service.push(
		{
			name: API_READ_METHOD.get,
			kind: 'get',
			emitted: true,
			// A child has no shapes (S6): it takes the typed include tree its flat read takes, not read options.
			params: [{ name: 'id' }, { name: family.child ? 'include' : 'read' }],
			returns: 'one',
			delegatesTo: repoRef(entityName, family.child ? FAMILY_METHOD.findWithBase : 'findById'),
			origin: BASE,
		},
		{
			name: API_READ_METHOD.page,
			kind: 'page',
			emitted: true,
			params: [{ name: 'listQuery' }, { name: 'listOptions' }],
			returns: 'many',
			delegatesTo: repoRef(entityName, 'list'),
			// A child's list has two roots (S5): child-rooted (`list` / `count`) for a child-column sort or a filter,
			// base-rooted (`listFlat` / `countFlat`) otherwise. Both paths are named.
			alsoCalls: family.child
				? [repoRef(entityName, 'count'), repoRef(entityName, FAMILY_METHOD.listFlat), repoRef(entityName, FAMILY_METHOD.countFlat)]
				: [repoRef(entityName, 'count'), ...(hasCustomFields ? [repoRef(entityName, CUSTOM_FIELDS_SEARCH_METHOD)] : [])],
			origin: BASE,
		},
	);
	if (searchOrigin !== null) {
		service.push({
			name: API_READ_METHOD.search,
			kind: 'search',
			emitted: true,
			params: [{ name: 'searchInput' }, { name: 'searchOptions' }],
			returns: 'many',
			// A search is the list with a `where`, so paging, sort and the envelope are the list's own (#744).
			delegatesTo: serviceRef(entityName, API_READ_METHOD.page),
			origin: searchOrigin,
		});
	}

	// Every finder is forwarded — the service applies no precedence skip; a forwarder whose finder lost to an
	// FK finder calls the FK finder of the same name.
	for (const f of finders) {
		service.push({
			name: f.name,
			kind: 'finder',
			emitted: true,
			params: f.projection ? finderParams(f.by) : [...finderParams(f.by), { name: 'opts' }],
			returns: finderReturns(f),
			delegatesTo: repoRef(entityName, f.name),
			origin: fromYaml(['queries', f.index]),
		});
	}

	for (const cap of composition.capabilities) {
		for (const { name, action } of cap.forwarderMethods ?? []) {
			// `generate: { writes: false }` takes off a forwarder that writes, as it does the generated writes, and `insert_only`
			// one that changes a row that is there.
			if (ACTIONS[action].writes && (writesOff !== null || (onlyAdds && action !== 'create'))) continue;
			service.push({
				name,
				kind: 'capability_forwarder',
				action,
				emitted: true,
				params: [{ name: '...args' }],
				returns: 'forwarded',
				delegatesTo: repoRef(entityName, name),
				origin: { from: 'capability', capability: cap.name },
			});
		}
	}

	const selfIdParam = idParamName(entityName);
	for (const fan of junctionFanOut(entityName, input)) {
		const at: YamlRef = { doc: { kind: 'junction', name: fan.junction }, path: ['between', fan.side === 'left' ? 0 : 1] };
		const origin: Origin = { from: 'yaml', at };
		const counterpartyIdParam = idParamName(fan.counterparty);
		service.push(
			{
				name: junctionAttachName(fan.side, fan.counterparty),
				kind: 'junction_attach',
				emitted: true,
				params: [{ name: selfIdParam }, { name: counterpartyIdParam }, { name: 'link' }, { name: 'tx' }],
				returns: 'one',
				delegatesTo: serviceRef(fan.junction, 'attach'),
				origin,
			},
			{
				name: junctionDetachName(fan.side, fan.counterparty),
				kind: 'junction_detach',
				emitted: true,
				params: [{ name: selfIdParam }, { name: counterpartyIdParam }, { name: 'tx' }],
				returns: 'none',
				delegatesTo: serviceRef(fan.junction, 'detach'),
				origin,
			},
			{
				name: junctionListName(fan.counterpartyPlural),
				kind: 'junction_list',
				emitted: true,
				params: [{ name: selfIdParam }, { name: 'opts' }],
				returns: 'many',
				delegatesTo: serviceRef(fan.junction, 'listAssoc'),
				origin,
			},
		);
		if (fan.hasIsPrimary) {
			service.push({
				name: junctionSetPrimaryName(fan.counterpartyPlural),
				kind: 'junction_set_primary',
				emitted: true,
				params: [{ name: selfIdParam }, { name: counterpartyIdParam }, { name: 'tx' }],
				returns: 'none',
				delegatesTo: serviceRef(fan.junction, 'setPrimary'),
				origin,
			});
		}
	}

	const eav = definition.eav === true;
	const eavValueTable = definition.eav_value_table === true;
	if (hasCustomFields) {
		service.push({ name: CUSTOM_FIELDS_METHOD, kind: 'custom_fields', emitted: true, params: [], returns: 'many', delegatesTo: repoRef(entityName, CUSTOM_FIELDS_METHOD), origin: fromYaml(['custom_fields']) });
	}
	if (eav) {
		const origin = fromYaml(['eav']);
		service.push(
			{
				name: 'findByIdWithFields',
				kind: 'eav_read',
				emitted: true,
				params: [{ name: 'id' }],
				returns: 'one',
				delegatesTo: repoRef(entityName, 'findById'),
				origin,
			},
			{
				name: 'listWithFields',
				kind: 'eav_read',
				emitted: true,
				params: [],
				returns: 'many',
				delegatesTo: repoRef(entityName, 'list'),
				origin,
			},
		);
	}
	if (eavValueTable) {
		const origin = fromYaml(['eav_value_table']);
		service.push(
			{
				name: 'upsertFieldsTransactional',
				kind: 'eav_write',
				emitted: true,
				params: [{ name: 'entityType' }, { name: 'entityId' }, { name: 'userId' }, { name: 'fields' }, { name: 'tx' }],
				returns: 'none',
				delegatesTo: repoRef(entityName, 'upsertCurrentValues'),
				origin,
			},
			{
				name: 'requireFieldsWrite',
				kind: 'eav_ask',
				emitted: true,
				params: [],
				returns: 'none',
				origin,
			},
			{
				name: 'findMergedByEntity',
				kind: 'eav_read',
				emitted: true,
				params: [{ name: 'entityType' }, { name: 'entityId' }],
				returns: 'one',
				delegatesTo: repoRef(entityName, 'findByEntityIdAndType'),
				origin,
			},
		);
	}

	const emittedService = new Set(service.map((m) => m.name));
	// The library's own come too when an app's pattern extends one and doesn't list them: the class has them all the same.
	for (const name of [...splitMethodList(composition.serviceInheritedMethods), ...composition.libraryServiceReads]) {
		if (emittedService.has(name)) continue;
		emittedService.add(name);
		service.push({
			name,
			kind: 'inherited',
			// The library's bases ask for it themselves. An app's own base asks what its author wrote, which nothing here can see.
			...(composition.libraryServiceReads.includes(name) ? { action: 'read' as const } : {}),
			emitted: false,
			params: [],
			returns: 'forwarded',
			origin: { from: 'pattern', pattern: composition.patternName },
		});
	}

	// ── The typed events the service's writes publish (LAYER-3, ADR-049 §2) ──
	// One per write event `emits:` names, whether or not the service has the public write: `BaseService`'s bodies publish
	// it, and a method of the app's own calls those (LAYER-3b).
	const publishes: PublishedEvent[] = WRITE_EVENTS.flatMap((write) => {
		const event = writeEventType(entityName, write);
		const index = (definition.emits ?? []).indexOf(event);
		return index === -1 ? [] : [{ write, event, origin: fromYaml(['emits', index]) }];
	});

	// ── Use cases ───────────────────────────────────────────────────────────
	const useCases: UseCase[] = [
		{
			className: useCaseClassName('find_by_id', entityName, plural),
			kind: 'find_by_id',
			// One line: the service's API read owns the default shape and the not-found (LAYER-2).
			calls: serviceRef(entityName, API_READ_METHOD.get),
			origin: BASE,
		},
		{
			className: useCaseClassName('list', entityName, plural),
			kind: 'list',
			calls: serviceRef(entityName, API_READ_METHOD.page),
			origin: BASE,
		},
	];
	if (eav) {
		const origin = fromYaml(['eav']);
		useCases.push(
			{
				className: useCaseClassName('find_by_id_with_fields', entityName, plural),
				kind: 'find_by_id_with_fields',
				calls: serviceRef(entityName, 'findByIdWithFields'),
				origin,
			},
			{
				className: useCaseClassName('list_with_fields', entityName, plural),
				kind: 'list_with_fields',
				calls: serviceRef(entityName, 'listWithFields'),
				origin,
			},
		);
	}
	if (hasCustomFields) {
		useCases.push({
			className: useCaseClassName('custom_fields', entityName, plural),
			kind: 'custom_fields',
			calls: serviceRef(entityName, CUSTOM_FIELDS_METHOD),
			origin: fromYaml(['custom_fields']),
		});
	}
	if (generateWrites) {
		for (const kind of ['create', 'update', 'delete'] as const) {
			if (kind === 'create' ? !generateCreate : !generateChanges) continue;
			useCases.push({
				className: useCaseClassName(kind, entityName, plural),
				kind,
				calls: serviceRef(entityName, WRITE_METHOD[kind]),
				origin: BASE,
			});
		}
	}
	for (const f of finders) {
		useCases.push({
			className: queryUseCaseClassName(f.name, entityName),
			kind: 'query',
			calls: serviceRef(entityName, f.name),
			origin: fromYaml(['queries', f.index]),
		});
	}
	if (searchOrigin !== null) {
		useCases.push({
			className: useCaseClassName('search', entityName, plural),
			kind: 'search',
			calls: serviceRef(entityName, API_READ_METHOD.search),
			origin: searchOrigin,
		});
	}

	// ── HTTP ────────────────────────────────────────────────────────────────
	const api = definition.api;
	const apiBlock = typeof api === 'object' && api !== null ? api : null;
	const rest = exposure(definition, 'rest');
	const includeRoutes = apiBlock?.includes ? Object.keys(apiBlock.includes) : [];
	const includeRoute = (key: 'list' | 'find_by_id') =>
		typedInclude && includeRoutes.includes(key) ? { includeRoute: key } : {};

	const routes: Route[] = [];
	if (rest.exposed) {
		const controller = controllerClassName(entityName);
		const crud = (
			verb: Route['verb'],
			subPath: string | undefined,
			handler: string,
			op: Parameters<typeof operationId>[0],
			useCase: string,
			origin: Origin,
			extra: Partial<Route> = {},
		): Route => ({
			verb,
			path: routePath(plural, subPath),
			controller,
			handler,
			operationId: operationId(op, entityName, plural),
			useCase,
			...extra,
			origin,
		});
		const eavOrigin = fromYaml(['eav']);
		routes.push(
			crud('GET', undefined, 'getAll', 'list', useCaseClassName('list', entityName, plural), BASE, includeRoute('list')),
		);
		if (eav) {
			routes.push(
				crud(
					'GET',
					'with-fields',
					'getAllWithFields',
					'list_with_fields',
					useCaseClassName('list_with_fields', entityName, plural),
					eavOrigin,
				),
			);
		}
		if (hasCustomFields) {
			// Before `:id`, which would take it for one.
			routes.push(
				crud('GET', 'custom-fields', 'getCustomFields', 'custom_fields', useCaseClassName('custom_fields', entityName, plural), fromYaml(['custom_fields'])),
			);
		}
		routes.push(
			crud(
				'GET',
				':id',
				'getById',
				'find_by_id',
				useCaseClassName('find_by_id', entityName, plural),
				BASE,
				includeRoute('find_by_id'),
			),
		);
		if (eav) {
			routes.push(
				crud(
					'GET',
					':id/with-fields',
					'getByIdWithFields',
					'find_by_id_with_fields',
					useCaseClassName('find_by_id_with_fields', entityName, plural),
					eavOrigin,
				),
			);
		}
		if (generateWrites) {
			if (generateCreate) {
				routes.push(crud('POST', undefined, 'create', 'create', useCaseClassName('create', entityName, plural), BASE));
			}
			if (generateChanges) {
				routes.push(
					crud('PATCH', ':id', 'update', 'update', useCaseClassName('update', entityName, plural), BASE),
					crud('DELETE', ':id', 'remove', 'delete', useCaseClassName('delete', entityName, plural), BASE),
				);
			}
		}
		if (searchOrigin !== null) {
			routes.push({
				verb: 'GET',
				path: routePath(plural, 'search'),
				controller: searchControllerClassName(entityName),
				handler: 'search',
				operationId: operationId('search', entityName, plural),
				useCase: useCaseClassName('search', entityName, plural),
				origin: searchOrigin,
			});
		}
	}

	const commandsOff = commandsDisabledBy(definition);
	const lifecycleOff = lifecycleEventsDisabledBy({ entity: definition.entity, generate: definition.generate }, input.inheritanceBase);
	const commands = commandsOff ? [] : deriveCommands(entityName, plural, useCases, routes, includeRoute);

	const http: EntityApiSurface['http'] = {
		enabled: rest.exposed,
		routes,
		includeRoutes,
		includesConst: includesConstName(plural),
		...(rest.exposed
			? { tag: plural, routesFunction: routesFunctionName(entityName), registerPathsFunction: registerPathsName(entityName) }
			: {}),
	};
	if (!rest.exposed) http.disabledBy = ref(rest.at);

	return {
		entity: entityName,
		plural,
		className: entityClassName(entityName),
		repository: {
			className: repositoryClassName(entityName),
			baseClass: composition.repositoryBaseClass,
			typedInclude,
			methods: repository,
		},
		service: { className: serviceClassName(entityName), baseClass: composition.serviceBaseClass, methods: service, publishes },
		useCases,
		...(input.inOwnersCreate === null ? {} : { inOwnersCreate: input.inOwnersCreate }),
		...(input.createParts.length === 0 ? {} : { createParts: input.createParts.map(createPart) }),
		commands,
		commandsConst: commandsConstName(entityName),
		http,
		// Recorded only when writes are off, so an entity that emits them carries no new key.
		...(writesOff ? { writesDisabledBy: ref(writesOff) } : {}),
		// Recorded only for an entity whose rows are only ever added.
		...(changesOff ? { changesDisabledBy: ref(changesOff) } : {}),
		// Recorded only when commands are off (ID-1: identity's entities), so an entity that has them carries no new key.
		...(commandsOff ? { commandsDisabledBy: ref(commandsOff) } : {}),
		// Recorded only when a write records no lifecycle events (LAYER-3).
		...(lifecycleOff ? { lifecycleEventsDisabledBy: lifecycleOff } : {}),
		// Recorded only for a base with no create of its own; the note names the kinds that all have a child table.
		...(createOff
			? {
					createDisabledBy: {
						...ref(createOff),
						note: `every kind has a child table: ${input.inheritanceChildren.map((c) => c.as).join(', ')}`,
					},
				}
			: {}),
	};
}

function createPart(part: PartInCreate): CreatePart {
	const key = camelCase(part.inverse);
	return { entity: part.part, relationship: part.relationship, key, property: `${key}Service`, serviceClass: serviceClassName(part.part) };
}

/**
 * One command per use case but a declarative query (H-1): its name, effect and flat input, and, when routed, how a
 * request carries that input. The include is always part of a find's and a list's input, so a way in that passes one
 * where nothing is allowlisted is refused, as the Nest controller refuses `?include=` on such a route.
 */
export function deriveCommands(
	entityName: string,
	plural: string,
	useCases: readonly UseCase[],
	routes: readonly Route[],
	includeRoute: (key: 'list' | 'find_by_id') => { includeRoute?: 'list' | 'find_by_id' },
): EntityCommand[] {
	const commands: EntityCommand[] = [];
	for (const u of useCases) {
		if (u.kind === 'query') continue;
		const kind = u.kind;
		const route = routes.find((r) => r.useCase === u.className);
		const shape = COMMAND_SHAPES[kind];
		commands.push({
			name: commandName(kind, entityName),
			procedure: procedureName(kind),
			summary: shape.summary(entityName, plural),
			useCase: u.className,
			kind,
			useCaseKey: useCaseKey(kind),
			// The effect is the `ACTIONS` row's that gates this kind, so a command's effect and its permission have one source.
			effect: ACTIONS[actionGatingUseCase(kind)].effect,
			input: shape.input,
			...(shape.includeKey ? includeRoute(shape.includeKey) : {}),
			...(route
				? { http: { tag: plural, verb: route.verb, path: route.path, binding: shape.binding, success: SUCCESS_STATUS[route.verb] } }
				: {}),
			origin: u.origin,
		});
	}
	return commands;
}


/**
 * Each use case kind's command: its summary and input (its effect is its `ACTIONS` row's, `src/access/actions.ts`);
 * the `api.includes` key its include resolves against; and how an HTTP request carries the input (the path, the
 * query — `'all'` for every read, so its schema sees a key it doesn't take — and the body).
 * The Nest controller prints its `@ApiOperation` summaries from the same rows.
 */
const COMMAND_SHAPES: Readonly<
	Record<
		EntityCommand['kind'],
		{
			summary: (entityName: string, plural: string) => string;
			input: EntityCommand['input'];
			includeKey?: 'list' | 'find_by_id';
			binding: NonNullable<EntityCommand['http']>['binding'];
		}
	>
> = {
	list: {
		summary: (_e, p) => `List ${p}`,
		input: { id: false, include: true, query: 'list' },
		includeKey: 'list',
		binding: { path: [], query: 'all', body: false },
	},
	find_by_id: {
		summary: (e) => `Find ${e} by id`,
		input: { id: true, include: true },
		includeKey: 'find_by_id',
		binding: { path: ['id'], query: 'all', body: false },
	},
	list_with_fields: {
		summary: (_e, p) => `List ${p} with EAV fields`,
		input: { id: false, include: false },
		binding: { path: [], query: 'all', body: false },
	},
	custom_fields: {
		summary: (e) => `List the custom fields a ${e} may have here`,
		input: { id: false, include: false },
		binding: { path: [], query: 'all', body: false },
	},
	find_by_id_with_fields: {
		summary: (e) => `Find ${e} with EAV fields`,
		input: { id: true, include: false },
		binding: { path: ['id'], query: 'all', body: false },
	},
	search: {
		summary: (_e, p) => `Search ${p}`,
		input: { id: false, include: false, query: 'search' },
		binding: { path: [], query: 'all', body: false },
	},
	create: {
		summary: (e) => `Create ${e}`,
		input: { id: false, include: false, dto: 'create' },
		binding: { path: [], query: [], body: true },
	},
	update: {
		summary: (e) => `Update ${e}`,
		input: { id: true, include: false, dto: 'update' },
		binding: { path: ['id'], query: [], body: true },
	},
	delete: {
		summary: (e) => `Delete ${e}`,
		input: { id: true, include: false },
		binding: { path: ['id'], query: [], body: false },
	},
};

/** The `queries:` entries that are a finder by columns, each with its place in the block and the name it takes. */
function findersOf(definition: EntityDefinitionInput) {
	return (definition.queries ?? []).flatMap((q, index) => {
		if (q == null || q.by === undefined) return [];
		const by = q.by;
		const select = q.select ?? [];
		const unique = q.unique ?? false;
		const projection = q.via != null || select.length > 0;
		return [{ q, index, by, select, unique, projection, name: finderName({ by, select }) }];
	});
}

type Finder = ReturnType<typeof findersOf>[number];

/** A finder that only says which columns, and in what order: a `belongs_to`'s finder of the same name is printed for it. */
const isPlainFinder = (f: Finder) => !f.unique && !f.projection;

export interface FinderIssue {
	readonly message: string;
	/** What is there, or what to write instead, one line each. */
	readonly instead: readonly string[];
}

/**
 * What a `queries:` block says that no generated finder can carry (#903), so it is refused and never dropped: two entries
 * that take one name, since an entity has one finder of a name; an `order:` that is not one column and then `asc`, `desc`
 * or nothing; and an `order:` on a `unique:` finder, which gives one row.
 */
export function finderIssues(definition: EntityDefinitionInput): FinderIssue[] {
	const entity = definition.entity.name;
	const finders = findersOf(definition);
	const said = (f: Finder) =>
		Object.entries(f.q)
			.map(([key, value]) => `${key}: ${Array.isArray(value) ? `[${value.join(', ')}]` : String(value)}`)
			.join(', ');

	const clashes = [...new Set(finders.map((f) => f.name))].flatMap((name): FinderIssue[] => {
		const same = finders.filter((f) => f.name === name);
		if (same.length < 2) return [];
		const paths = same.map((f) => `'queries[${f.index}]'`);
		return [
			{
				message: `'${entity}': ${paths.slice(0, -1).join(', ')} and ${paths.at(-1)} are each '${name}', and an entity has one finder of a name. Keep one of them, with what you want on it:`,
				instead: same.map((f) => `queries[${f.index}]: { ${said(f)} }`),
			},
		];
	});

	const orders = finders.flatMap((f): FinderIssue[] => {
		const { order } = f.q;
		if (!order) return [];
		const says = `'${entity}': 'queries[${f.index}].order' is '${order}'`;
		if (f.unique) return [{ message: `${says}, and a 'unique:' finder gives one row: leave out 'order:'.`, instead: [] }];
		const [column, direction, ...rest] = order.trim().split(/\s+/);
		if (/^\w+$/.test(column!) && rest.length === 0 && ['asc', 'desc', undefined].includes(direction)) return [];
		return [{ message: `${says}: write one column, then 'asc', 'desc' or nothing.`, instead: [] }];
	});
	return [...clashes, ...orders];
}

function inherited(name: string, origin: Origin): RepositoryMethod {
	return { name, kind: 'inherited', emitted: false, params: [], returns: 'forwarded', readOptions: 'none', origin };
}

/** `created_at desc` → `{ column: 'created_at', direction: 'desc' }`; no direction is ascending. */
function parseOrder(order: string | undefined): RepositoryMethod['order'] | undefined {
	if (order == null) return undefined;
	const [column, direction] = order.trim().split(/\s+/);
	if (!column) return undefined;
	return { column, direction: direction === 'desc' ? 'desc' : 'asc' };
}

interface FanOut {
	junction: string;
	side: JunctionSide;
	counterparty: string;
	counterpartyPlural: string;
	hasIsPrimary: boolean;
}

/**
 * The junctions mirrored onto this entity's service (JUNC-0): one per junction naming it in `between:` whose
 * side is exposed (`expose_on_parent.<side>`, default true), in junction-name order.
 */
function junctionFanOut(entityName: string, input: EntityApiInput): FanOut[] {
	const fans: FanOut[] = [];
	const sorted = [...input.junctions]
		.filter((j) => j.between.length === 2)
		.map((j) => ({ j, name: junctionName([j.between[0] ?? '', j.between[1] ?? '']) }))
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const { j, name } of sorted) {
		const [left, right] = [j.between[0] ?? '', j.between[1] ?? ''];
		if (left !== entityName && right !== entityName) continue;
		const side: JunctionSide = left === entityName ? 'left' : 'right';
		if (j.expose_on_parent?.[side] === false) continue;
		const counterparty = side === 'left' ? right : left;
		const block = input.entityLookup(counterparty);
		if (!block) {
			throw new Error(`[codegen] junction '${name}': endpoint '${counterparty}' has no entity YAML.`);
		}
		fans.push({
			junction: name,
			side,
			counterparty,
			counterpartyPlural: pluralOf(block),
			hasIsPrimary: j.is_primary !== false,
		});
	}
	return fans;
}
