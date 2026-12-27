/**
 * Every name the generated backend API surface carries — one rule each, as a named export (ADR-046).
 *
 * Each rule reproduces what the backend templates emit TODAY, oddities included (PLAN §3.4): a to-many relation
 * method and a non-self `belongs_to` method carry the raw YAML name, `operationId` pluralises by appending `s`,
 * and the controller prefix is the raw `plural:`. Byte identity is Phase B's gate; this module already agrees.
 *
 * Hygen-safe: `entity-locals.js` will import this module (ADR-046 Phase B), so it imports only modules that
 * ship in the package's `files`. The case primitive is `src/config/file-naming.ts`'s — never a local copy.
 */

import { camelCase, emittedStem, kebab, pascalCase } from '../../config/file-naming.js';

export { pascalCase };

/** A YAML column as a TypeScript parameter / property name: `account_id` → `accountId`. */
export function paramName(field: string): string {
	return camelCase(field);
}

/** The id parameter naming one entity: `deal_state` → `dealStateId`. */
export function idParamName(entityName: string): string {
	return `${camelCase(entityName)}Id`;
}

// ---------------------------------------------------------------------------
// Classes
// ---------------------------------------------------------------------------

export function entityClassName(entityName: string): string {
	return pascalCase(entityName);
}

/**
 * The database type name and the exported const of an enum field — namespaced by the OWNING entity so two entities'
 * same-named enums never collide (`communication_kind` / `communicationKindEnum`). `deriveFieldFacts` and every
 * importer of an enum read this one rule. A name only: what declares the enum is the target's renderer.
 */
export function enumTypeNames(entityName: string, fieldName: string): { dbName: string; enumName: string } {
	const dbName = entityName ? `${entityName}_${fieldName}` : fieldName;
	return { dbName, enumName: `${camelCase(dbName)}Enum` };
}

/**
 * The Zod schema names a module's DTO files export, and the file stem of each (no folder, no extension) — the one
 * owner of both, so a child's import of its base's schema and the base's own export cannot drift (RFC-0006 §5).
 */
export function dtoSchemaNames(entityName: string): {
	createSchema: string;
	updateSchema: string;
	outputSchema: string;
	ownOutputSchema: string;
	ofKindSchema: string;
} {
	const c = entityClassName(entityName);
	return {
		createSchema: `Create${c}Schema`,
		updateSchema: `Update${c}Schema`,
		outputSchema: `${c}OutputSchema`,
		ownOutputSchema: `${c}OwnOutputSchema`,
		ofKindSchema: `${c}OfKindSchema`,
	};
}

export function dtoFileStem(entityName: string, kind: 'create' | 'update' | 'output' | 'ofKind'): string {
	switch (kind) {
		case 'create':
			return emittedStem('create', entityName);
		case 'update':
			return emittedStem('update', entityName);
		case 'output':
			return emittedStem(entityName, 'output');
		case 'ofKind':
			return emittedStem(entityName, 'of-kind');
	}
}

export function repositoryClassName(entityName: string): string {
	return `${pascalCase(entityName)}Repository`;
}

/**
 * The name another entity's repository goes by where a class is handed one: under pattern-stack wiring, its key in
 * `<Entity>ServiceDeps` (PW-3; today only an EAV value table's definition repository). One rule for the template and
 * the composition emitter.
 */
export function repositoryPropertyName(entityName: string): string {
	return `${camelCase(entityName)}Repo`;
}

/** The `<entity>.wiring.ts` factory that builds an entity's repository (PW-3); the template and the composition both print it. */
export function repositoryFactoryName(entityName: string): string {
	return `create${repositoryClassName(entityName)}`;
}

/** The `<entity>.wiring.ts` factory that builds an entity's service and use cases (PW-3). */
export function servicesFactoryName(entityName: string): string {
	return `create${pascalCase(entityName)}Services`;
}

/**
 * Under pattern-stack wiring (PW-3b): the type a context holds an entity's repository by — the repository class's public
 * members, structurally, so a test can hand a context a fake. Declared in `<entity>.wiring.ts`, gathered into the
 * context's `<Context>Repositories` bundle by the composition.
 */
export function repositoryPortName(entityName: string): string {
	return `${pascalCase(entityName)}RepositoryPort`;
}

/** Under pattern-stack wiring (PW-3b): a context module's repository bundle type — `crm` → `CrmRepositories` (d27). */
export function repositoriesBundleName(moduleName: string): string {
	return `${pascalCase(moduleName)}Repositories`;
}

/** Under pattern-stack wiring (PW-3b): the function in `<entity>.wiring.ts` that registers the entity's DTO schemas. */
export function registerSchemasName(entityName: string): string {
	return `register${pascalCase(entityName)}Schemas`;
}

/**
 * The property a parent service holds a fanned-out junction's service by (JUNC-0), and under pattern-stack wiring its key in
 * `<Entity>ServiceDeps` (PW-3c). One rule for the junction prompts and the composition emitter.
 */
export function junctionServicePropertyName(junctionName: string): string {
	return `${camelCase(junctionName)}Service`;
}

/** The `<junction>.wiring.ts` factory that builds a junction's service over both ends' repositories (PW-3c). */
export function junctionServiceFactoryName(junctionName: string): string {
	return `create${serviceClassName(junctionName)}`;
}

export function serviceClassName(entityName: string): string {
	return `${pascalCase(entityName)}Service`;
}

/** A module's class: the table export's plural, PascalCased — `deal_states` → `DealStatesModule`. */
export function moduleClassName(plural: string): string {
	return `${pascalCase(plural)}Module`;
}

export function controllerClassName(entityName: string): string {
	return `${pascalCase(entityName)}Controller`;
}

export function searchControllerClassName(entityName: string): string {
	return `${pascalCase(entityName)}SearchController`;
}

/** The use-case kinds whose class name is fixed by the entity alone. */
export type FixedUseCaseKind =
	| 'find_by_id'
	| 'list'
	| 'create'
	| 'update'
	| 'delete'
	| 'find_by_id_with_fields'
	| 'list_with_fields'
	| 'custom_fields'
	| 'search';

/**
 * A use case's class name. The singular kinds name the entity (`FindDealStateByIdUseCase`), the list kinds its
 * plural (`ListDealStatesUseCase`, `SearchDealsUseCase`).
 */
export function useCaseClassName(kind: FixedUseCaseKind, entityName: string, plural: string): string {
	const e = pascalCase(entityName);
	const p = pascalCase(plural);
	switch (kind) {
		case 'find_by_id':
			return `Find${e}ByIdUseCase`;
		case 'list':
			return `List${p}UseCase`;
		case 'create':
			return `Create${e}UseCase`;
		case 'update':
			return `Update${e}UseCase`;
		case 'delete':
			return `Delete${e}UseCase`;
		case 'find_by_id_with_fields':
			return `Find${e}ByIdWithFieldsUseCase`;
		case 'list_with_fields':
			return `List${p}WithFieldsUseCase`;
		case 'custom_fields':
			return `List${e}CustomFieldsUseCase`;
		case 'search':
			return `Search${p}UseCase`;
	}
}

/** A use case's key in its entity's `useCases` (the composition's): the kind, camelCased (`find_by_id` → `findById`). */
export function useCaseKey(kind: FixedUseCaseKind): string {
	return camelCase(kind);
}

/** The verb a use case's command is named by: `find_by_id` → `find`, `list_with_fields` → `list-with-fields`. */
const COMMAND_VERBS: Readonly<Record<FixedUseCaseKind, string>> = {
	find_by_id: 'find',
	list: 'list',
	create: 'create',
	update: 'update',
	delete: 'delete',
	find_by_id_with_fields: 'find-with-fields',
	list_with_fields: 'list-with-fields',
	custom_fields: 'custom-fields',
	search: 'search',
};

/** A command's name, as a caller types it: the entity, kebab-cased, then the verb (`deal-state find`, H-1). */
export function commandName(kind: FixedUseCaseKind, entityName: string): string {
	return `${kebab(entityName)} ${COMMAND_VERBS[kind]}`;
}

/** A command's tRPC procedure, under its entity's router: the same verb, camel-cased (`findWithFields`, TRPC-1). */
export function procedureName(kind: FixedUseCaseKind): string {
	return camelCase(COMMAND_VERBS[kind].replaceAll('-', '_'));
}

/** An entity's tRPC router key: its plural, as the REST paths, the store and `db.query` are keyed (`workOrders`). */
export function trpcRouterKey(plural: string): string {
	return camelCase(plural);
}

/** The function in `<entity>.routes.ts` that registers an entity's operations in the OpenAPI document (H-1b2). */
export function registerPathsName(entityName: string): string {
	return `register${pascalCase(entityName)}Paths`;
}

/** The function in `<entity>.routes.ts` that builds an entity's Hono routes (H-1b): `deal_state` → `dealStateRoutes`. */
export function routesFunctionName(entityName: string): string {
	return `${camelCase(entityName)}Routes`;
}

/** The export that lists an entity's commands, in `<entity>.commands.ts`: `deal_state` → `dealStateCommands`. */
export function commandsConstName(entityName: string): string {
	return `${camelCase(entityName)}Commands`;
}

/**
 * A `queries:` finder's use-case class: the finder name with the entity spliced in after `Find`, so two
 * entities' `findByName` stay distinct — `findByDomain` on `account` → `FindAccountByDomainUseCase`.
 */
export function queryUseCaseClassName(finder: string, entityName: string): string {
	return `${pascalCase(finder).replace(/^Find/, `Find${pascalCase(entityName)}`)}UseCase`;
}

// ---------------------------------------------------------------------------
// Repository finders
// ---------------------------------------------------------------------------

/** The two halves of a `queries:` entry that name its finder. */
export interface FinderNameInput {
	by?: readonly string[] | null;
	select?: readonly string[] | null;
}

/**
 * A `queries:` finder: `findBy` + the `by:` columns joined by `And`; with a `select:` projection the picked
 * fields come first, pluralised by appending `s` — `findEmailsByOpportunityId`.
 */
export function finderName(query: FinderNameInput): string {
	const byPart = (query.by ?? []).map(pascalCase).join('And');
	const select = query.select ?? [];
	if (select.length > 0) return `find${select.map(pascalCase).join('And')}sBy${byPart}`;
	return `findBy${byPart}`;
}

/** A `belongs_to`'s FK-traversal finder, from its foreign key: `account_id` → `findByAccountId`. */
export function fkFinderName(foreignKey: string): string {
	return `findBy${pascalCase(foreignKey)}`;
}

// ---------------------------------------------------------------------------
// Relation keys
// ---------------------------------------------------------------------------

export interface RelationKeyNameInput {
	/** The relationship's YAML key. */
	name: string;
	/** The role that derived it, when a role did. */
	role?: string | null;
	foreignKey: string;
	/** The relationship targets its own entity. */
	isSelf: boolean;
}

/**
 * The key that names one key-holding edge's members: today the Integrated write key, `<relationKey>ExternalId`, which
 * the template's write type (`processBelongsTo`) and the sink (`buildSinkInput`) both name by it. (It also named the
 * service's two-query parent fetch, deleted by LAYER-1.)
 *
 * - from a role: the role, camel-cased.
 * - onto self: the FK column without `_id`, camel-cased (`parent_account_id` → `parentAccount`), so it cannot
 *   collide with the entity's own name.
 * - any other: the YAML key, verbatim (#731 — two edges onto one target are two keys).
 */
export function relationKeyName(rel: RelationKeyNameInput): string {
	if (rel.role) return camelCase(rel.role);
	if (rel.isSelf) {
		const base = rel.foreignKey.endsWith('_id') ? rel.foreignKey.slice(0, -3) : rel.foreignKey;
		return camelCase(base);
	}
	return rel.name;
}

// ---------------------------------------------------------------------------
// Junction fan-out (JUNC-0) — the methods a junction mirrors onto each parent
// ---------------------------------------------------------------------------

export type JunctionSide = 'left' | 'right';

/** `attach<Counterparty>` on the left parent, `addTo<Counterparty>` on the right. */
export function junctionAttachName(side: JunctionSide, counterparty: string): string {
	return side === 'left' ? `attach${pascalCase(counterparty)}` : `addTo${pascalCase(counterparty)}`;
}

/** `detach<Counterparty>` on the left parent, `removeFrom<Counterparty>` on the right. */
export function junctionDetachName(side: JunctionSide, counterparty: string): string {
	return side === 'left' ? `detach${pascalCase(counterparty)}` : `removeFrom${pascalCase(counterparty)}`;
}

/** `<counterparty plural>List` — the raw plural (#697). */
export function junctionListName(counterpartyPlural: string): string {
	return `${counterpartyPlural}List`;
}

/** `<counterparty plural>SetPrimary` — the raw plural (#697). */
export function junctionSetPrimaryName(counterpartyPlural: string): string {
	return `${counterpartyPlural}SetPrimary`;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** The controller prefix: the raw `plural:` (`deal_states`), not its kebab form. */
export function controllerPrefix(plural: string): string {
	return plural;
}

/** A route path: `/` + the controller prefix, then the handler's sub-path when it has one. */
export function routePath(plural: string, subPath?: string): string {
	const prefix = `/${controllerPrefix(plural)}`;
	return subPath ? `${prefix}/${subPath}` : prefix;
}

/** The route kinds that carry an `operationId`. */
export type OperationKind = 'list' | 'list_with_fields' | 'custom_fields' | 'find_by_id' | 'find_by_id_with_fields' | 'search' | 'create' | 'update' | 'delete';

/** An operation's id in the API document. One over many rows is named by the YAML's `plural:`: `listCategories`. */
export function operationId(kind: OperationKind, entityName: string, plural: string): string {
	const e = pascalCase(entityName);
	const many = pascalCase(plural);
	switch (kind) {
		case 'list':
			return `list${many}`;
		case 'list_with_fields':
			return `list${many}WithFields`;
		case 'custom_fields':
			return `list${e}CustomFields`;
		case 'find_by_id':
			return `find${e}ById`;
		case 'find_by_id_with_fields':
			return `find${e}ByIdWithFields`;
		case 'search':
			return `search${many}`;
		case 'create':
			return `create${e}`;
		case 'update':
			return `update${e}`;
		case 'delete':
			return `delete${e}`;
	}
}

/** The constant that reads an entity's custom fields (FIELDS-2): `PurchaseFields`, in its `<entity>.field-values.ts`. */
export const customFieldsConstName = (entityName: string): string => `${pascalCase(entityName)}Fields`;

/** The HTTP include allowlist constant, keyed off the table export: `deal_states` → `DEAL_STATES_API_INCLUDES`. */
export function includesConstName(plural: string): string {
	return `${plural.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_API_INCLUDES`;
}

/**
 * A generated module-level constant of one entity, `<ENTITY>_<SUFFIX>` (`meeting` + `BASE_KEYS` → `MEETING_BASE_KEYS`).
 * The one SCREAMING_CASE rule, shared with `includesConstName`: a camelCase boundary is a word break.
 */
export function familyConstName(entityName: string, suffix: string): string {
	return `${entityName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_${suffix}`;
}

/**
 * A generated module-level function of one entity, `<entity camel><Suffix>` (`communication` + `KindJoins` →
 * `communicationKindJoins`). The one camelCase-prefix rule for the family helpers the repository declares.
 */
export function familyHelperName(entityName: string, suffix: string): string {
	return `${camelCase(entityName)}${suffix}`;
}

// ----------------------------------------------------------------------------
// Joined-table family reads and writes (RFC-0006 §3–§4, #875)
// ----------------------------------------------------------------------------

/** The method names a family member's (or a `natural_key` entity's) repository and service carry. Fixed: no YAML spelling changes them. */
export const FAMILY_METHOD = {
	/** A child: the entity with its base row's columns hoisted to the root. */
	findWithBase: 'findWithBase',
	findManyWithBase: 'findManyWithBase',
	/** A base with child tables: reading across its kinds. */
	findAllKinds: 'findAllKinds',
	findKindById: 'findKindById',
	listKind: 'listKind',
	countKind: 'countKind',
	findOrphans: 'findOrphans',
	/** A base whose grant doesn't cover its kinds: which kind a row is, asked before it is changed (ACCESS-2c-2). */
	kindOf: 'kindOf',
	/** A child's list over its base's rows, flat — the base's `listKind`, hoisted; what the HTTP list reads (S5). */
	listFlat: 'listFlat',
	countFlat: 'countFlat',
	/** A child's pair write: these override the base class's, in the generated class body. */
	create: 'create',
	update: 'update',
	delete: 'delete',
	/** …its restore, and the locked read an update is compared with (LAYER-3). */
	restore: 'restore',
	findForWrite: 'findForWrite',
	/** `natural_key: true`: the entity's own, or a child's through its base's. */
	upsertByNaturalKey: 'upsertByNaturalKey',
} as const;

// ----------------------------------------------------------------------------
// The service's API reads (LAYER-2, ADR-049)
// ----------------------------------------------------------------------------

/**
 * The service's API reads: what the find-by-id, list and search routes and commands read. Fixed names, beside the plain
 * forwarders (`findById`, `list`: no options → the plain row, nullable), which hand-written code and the base classes
 * call (READ-1 §2.3). A pattern's service method of the same name is refused by the composition check
 * (`apiReadVocabulary`, `src/patterns/compose.ts`).
 */
export const API_READ_METHOD = {
	get: 'get',
	page: 'page',
	search: 'search',
} as const;

/**
 * The service's writes: what the create, update and delete routes and commands call (LAYER-3b). A generated service
 * declares its own, when the entity has them, so a pattern's service method of the same name is refused on every entity,
 * as is one named like the natural-key upsert (`writeVocabulary`, `src/patterns/compose.ts`).
 */
export const WRITE_METHOD = {
	create: 'create',
	update: 'update',
	delete: 'delete',
} as const;

// ----------------------------------------------------------------------------
// The event a write publishes (EVT-7 `emits:`)
// ----------------------------------------------------------------------------

/** The past tense each write's event type ends in: `create` publishes `<entity>_created`. */
export const WRITE_EVENTS = ['created', 'updated', 'deleted'] as const;
export type WriteEventName = (typeof WRITE_EVENTS)[number];

/** The type of the event a write publishes when the entity's `emits:` lists it: `contact_created`. */
export function writeEventType(entityName: string, write: WriteEventName): string {
	return `${entityName}_${write}`;
}
