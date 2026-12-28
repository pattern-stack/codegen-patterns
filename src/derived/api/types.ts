/**
 * The derived backend API surface — what the generator emits per entity, what each piece is called, and the
 * YAML declaration that caused it (ADR-046).
 *
 * Types only: zero runtime imports, so Studio's contract (`src/studio/shared/api.ts`) can re-export them.
 *
 * Deliberately NOT here (ADR-046 §4): TypeScript type strings, import paths, file paths, method bodies, SQL,
 * decorator text, DTO fields. Names, kinds, provenance, parameter names and result shape only.
 */
import type { ActionName } from '../../access/actions.js';
import type { RelationshipType } from '../../schema/relationship-kinds.js';
import type { WayIn } from '../../schema/expose.js';
import type { CommandHttp } from '../../../runtime/commands.js';
import type { Effect } from '@pattern-stack/wiring/commands';

/** A path into a YAML document: `['relationships', 'account']`, `['queries', 1]`. */
export type YamlPath = (string | number)[];

/** One declaration in one YAML document. */
export interface YamlRef {
	doc: { kind: 'entity' | 'junction'; name: string };
	path: YamlPath;
	note?: string;
}

/**
 * Why an entry exists. `yaml.at` is the declaration that won; `shadows` are declarations that resolved to the
 * same name and lost.
 */
export type Origin =
	| { from: 'base' }
	| { from: 'pattern'; pattern: string }
	| { from: 'capability'; capability: string }
	| { from: 'yaml'; at: YamlRef; shadows?: YamlRef[] };

/** A parameter by name. `field` is the YAML field it binds, when it binds one. No TypeScript type. */
export interface Param {
	name: string;
	field?: string;
}

/**
 * What a method resolves to.
 *
 * - `none` — returns nothing (`detach`, `setPrimary`, an EAV write).
 * - `swap` — two rows: the version that went live, and the one it replaced when there was one (VERSION-1).
 * - `forwarded` — whatever the method it forwards to returns. A capability forwarder's result is the
 *   capability's own method's, which the capability declares and codegen does not see.
 */
export type Shape = 'one' | 'many' | 'count' | 'projection' | 'none' | 'swap' | 'forwarded';

/**
 * A part's place in its owner's create (PART-4): over each way in, taken or not, with the line of the YAML that says so,
 * and what `createWithOwner` takes from the owner's row.
 */
export interface PartInCreate {
	owner: string;
	part: string;
	/** The part's `part_of` relationship. */
	relationship: string;
	/** The owner's name for its parts, as written. */
	inverse: string;
	/** The part's property that holds the owner's id. */
	keyProperty: string;
	/** The property of the tenant the two share, or `null`. */
	tenantProperty: string | null;
	/** The property of the user the part takes from its owner's row when it names none, or `null`. */
	userProperty: string | null;
	ways: Record<WayIn, { taken: boolean; at: YamlRef }>;
	/** Whether the owner's create body has the part: every way in the owner is open to takes it. */
	inBody: boolean;
}

/** One list of parts an owner's create takes (PART-4): the body's key and whose service saves its rows. */
export interface CreatePart {
	/** The part entity. */
	entity: string;
	/** The part's `part_of` relationship. */
	relationship: string;
	/** The body's key, and the answer's: the owner's name for its parts, camelCased. */
	key: string;
	/** The owner's create use case holds the part's service in this property. */
	property: string;
	serviceClass: string;
}

/** A method on a generated class, by entity, layer and name. */
export interface MethodRef {
	entity: string;
	layer: 'repository' | 'service';
	method: string;
}

/**
 * The read options a repository read takes (READ-1 §2.3). `with`: only the typed include (`{ with }`), no column
 * selection — a child's `listFlat`.
 */
export type ReadOptionsShape = 'none' | 'columns' | 'with' | 'columns+with';

export interface RepositoryMethod {
	name: string;
	kind:
		| 'find_by_id'
		| 'find_by_ids'
		| 'list'
		| 'count'
		/** `queries:` — a plain by-column finder. */
		| 'finder'
		/** `queries:` — a `via:` or `select:` finder. */
		| 'finder_projection'
		/** `belongs_to` — the FK-traversal finder. */
		| 'fk_finder'
		| 'eav_upsert'
		/** A child's flat read through its base row (`findWithBase`, `findManyWithBase`) — `inherits:` (RFC-0006 §3.2). */
		| 'with_base'
		/** A child's `listFlat` — this kind's rows over the base's, flat, filtered and sorted on base columns (RFC-0006 §3.3, S5). */
		| 'list_flat'
		/** A child's `countFlat` — how many rows `listFlat` ranges over. */
		| 'count_flat'
		/** A base's `findAllKinds` — every row, its child nested under its kind (`discriminator:`, RFC-0006 §3.3). */
		| 'all_kinds'
		/** A base's `findKindById` — one row by id with its child. */
		| 'kind_by_id'
		/** A base's `listKind` — one kind, flat, filtered and sorted on base columns. */
		| 'list_kind'
		/** A base's `countKind` — how many rows of one kind. */
		| 'count_kind'
		/** A base's `findOrphans` — a kind with a child table but no child row. */
		| 'orphans'
		/**
		 * A base's `kindOf`: which kind a live row is, or that there is none. Only for a base whose grant doesn't cover its
		 * kinds: its service asks for the row's kind's permission before it changes one (ACCESS-2c-2).
		 */
		| 'kind_of'
		/** A child's `create` — both rows in one transaction (`inherits:`, RFC-0006 §4.1). */
		| 'pair_create'
		/** A child's `update` — patch split across the two rows, one transaction. */
		| 'pair_update'
		/** A child's `delete` — both rows, one transaction. */
		| 'pair_delete'
		/** A child's `restore`: its base row's (LAYER-3). */
		| 'pair_restore'
		/** A child's `findForWrite` — the live flat row an update is about to change, its two rows locked, base first (LAYER-3). */
		| 'find_for_write'
		/** `create`, `update` and `findForWrite` of an entity with `custom_fields:`: the row and its values, one transaction (FIELDS-2). */
		| 'fields_create'
		| 'fields_update'
		| 'fields_find_for_write'
		/** Which custom fields the caller's tenant has, each with its type and options. */
		| 'fields_describe'
		/** What a page takes to match and to sort by custom fields, their keys looked up (FIELDS-2). */
		| 'fields_search'
		/** `update` of the entity that defines custom fields: refusing a new type, it says what to do instead (FIELDS-2). */
		| 'definition_update'
		/** `upsertByNaturalKey` on `natural_key: true` of the entity's own index (§4.2). */
		| 'upsert_own'
		/** `upsertByNaturalKey` through the base's natural key, by way of `inherits:` (§4.2). */
		| 'upsert_through_base'
		/** A base's `update`, which refuses a `kind` change (`discriminator:`, §4.1). */
		| 'kind_guard'
		/** A base's `create`, which refuses a kind that has a child table (`KindRequiresChildError`, §4.1). */
		| 'create_guard'
		/** An operation on a version (`version_of`, VERSION-1): `VERSION_OPERATIONS`' row of that name. */
		| 'version_operation'
		| 'inherited';
	/** `false`: the method lives on the base class or a capability mixin, not in the generated class body. */
	emitted: boolean;
	params: Param[];
	returns: Shape;
	readOptions: ReadOptionsShape;
	/** The FK finder takes `{ limit }`. */
	limit?: boolean;
	unique?: boolean;
	/** The method this one calls on another class (a child's `listFlat` reads its base repository's `listKind`). */
	delegatesTo?: MethodRef;
	order?: { column: string; direction: 'asc' | 'desc' };
	origin: Origin;
}

export interface ServiceMethod {
	name: string;
	kind:
		| 'read'
		| 'finder'
		| 'capability_forwarder'
		| 'junction_attach'
		| 'junction_detach'
		| 'junction_list'
		| 'junction_set_primary'
		| 'eav_read'
		| 'eav_write'
		/** Asks what `eav_write` asks and writes nothing: a use case that saves custom fields after a row calls it first. */
		| 'eav_ask'
		/** Which custom fields the caller's tenant has (FIELDS-2). */
		| 'custom_fields'
		/** The repository's `with_base` reads, forwarded. */
		| 'with_base'
		/** The repository's `listFlat` / `countFlat`, forwarded. */
		| 'list_flat'
		| 'count_flat'
		/** The repository's cross-kind reads, forwarded (same four kinds as the repository). */
		| 'all_kinds'
		| 'kind_by_id'
		| 'list_kind'
		| 'count_kind'
		/** The repository's `findOrphans`, forwarded. */
		| 'orphans'
		/**
		 * The entity's three writes, over `BaseService`'s bodies (LAYER-3b): a child's take its flat input and return its
		 * flat row. Listed when the entity has the write. `generate: { writes: false }` takes off all three, `insert_only`
		 * the update and the delete, and a base whose every kind has a child table has no `create`.
		 */
		| 'create'
		| 'update'
		| 'delete'
		/** `upsertByNaturalKey` on the entity's own natural key, forwarded; emits the pair's events. */
		| 'upsert_own'
		/** The same on an `insert_only` entity: it adds a row, or returns the one that is there as it is. */
		| 'upsert_add'
		/** `upsertByNaturalKey` through the base's natural key, forwarded; emits the pair's events. */
		| 'upsert_through_base'
		/**
		 * A part saved in its owner's own create (PART-4): `createWithOwner(owner, input, tx)`, on a part some way in takes
		 * (`PartInCreate`). `create_with_owner_ask` asks what it asks and writes nothing.
		 */
		| 'create_with_owner'
		| 'create_with_owner_ask'
		/** An operation on a version, forwarded; announces every version that changed. None with `generate: { writes: false }`. */
		| 'version_operation'
		/**
		 * The entity's API read of one row (LAYER-2, ADR-049): `get(id, read?)`, `detailed` by default (a family child
		 * reads flat, through its base row), and a missing row throws not-found. What the find-by-id route and command
		 * read.
		 */
		| 'get'
		/**
		 * The entity's API read of a page (LAYER-2): `page(listQuery?, { read?, where? })`, `summary` by default: paging,
		 * sort, the count, and a child's two roots. What the list route and command read.
		 */
		| 'page'
		/**
		 * The `queries: - name: search` read (LAYER-2): `search(input, { read? })`, `summary` by default, as `page` is: the
		 * declared filters ANDed into a `where`, paged by `page`.
		 */
		| 'search'
		| 'inherited';
	emitted: boolean;
	params: Param[];
	returns: Shape;
	/** The method this one calls. Resolved against the target's surface in the whole-set pass. */
	delegatesTo?: MethodRef;
	/**
	 * Further methods it calls on another path: a child's `page` reads `listFlat` / `countFlat` by default and `list` /
	 * `count` when a child column sorts or a filter applies (RFC-0006 §3.3, S5); a plain entity's reads `count`.
	 */
	alsoCalls?: MethodRef[];
	/**
	 * The action that gates it, on a kind that has no one action: a capability's forwarder says which it is (ACCESS-2c-1), and a
	 * read inherited from the library's own bases is a `read` (ACCESS-2c-2).
	 */
	action?: ActionName;
	origin: Origin;
}

export interface UseCase {
	className: string;
	kind:
		| 'find_by_id'
		| 'list'
		| 'create'
		| 'update'
		| 'delete'
		| 'find_by_id_with_fields'
		| 'list_with_fields'
		/** Which custom fields the caller's tenant has (`custom_fields:`, FIELDS-2). */
		| 'custom_fields'
		| 'query'
		| 'search';
	calls: MethodRef;
	origin: Origin;
}

/** A typed event one of the service's writes publishes (`emits:`), in the write's transaction (LAYER-3). */
export interface PublishedEvent {
	/** What the write is called once it has happened: the row of the service's `typedWriteEvents` it is printed as. */
	write: 'created' | 'updated' | 'deleted';
	/** The event's type: `contact_created`. */
	event: string;
	origin: Origin;
}

export interface Route {
	verb: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	/** `/contacts/:id` — the controller prefix plus the handler's sub-path. */
	path: string;
	controller: string;
	handler: string;
	operationId?: string;
	useCase: string;
	/** The `api.includes` key this handler resolves `?include=` against. */
	includeRoute?: 'list' | 'find_by_id';
	origin: Origin;
}

/**
 * A command (H-1): one use case as every way in calls it (HTTP, MCP tools, a CLI), with one flat input object. Every
 * use case but a declarative query has one; `http` is present when the use case is routed.
 */
export interface EntityCommand {
	/** As a caller types it: `contact create`. */
	name: string;
	/** Its tRPC procedure, under the entity's router: `create`, `findWithFields` (TRPC-1). */
	procedure: string;
	summary: string;
	useCase: string;
	kind: Exclude<UseCase['kind'], 'query'>;
	/** The use case's key in the entity's `useCases`: `findById`. */
	useCaseKey: string;
	/** Whether running it twice is safe: find / list / search read; update is idempotent; create / delete are not. */
	effect: Effect;
	/**
	 * What the input holds: the row's `id`; an `include` (checked against `includeRoute`'s allowlist, or refused when
	 * there's none); the create or update DTO's fields; the list query's (paging, sort), or the search's filters too.
	 */
	input: {
		id: boolean;
		include: boolean;
		dto?: 'create' | 'update';
		query?: 'list' | 'search';
	};
	/** The `api.includes` key the include resolves against; absent ⇒ every include is refused. */
	includeRoute?: 'list' | 'find_by_id';
	/** How the input arrives over HTTP: which fields the path, the query and the body carry, and a result's status. */
	http?: CommandHttp;
	origin: Origin;
}

export interface EntityApiSurface {
	entity: string;
	plural: string;
	className: string;
	repository: { className: string; baseClass: string; typedInclude: boolean; methods: RepositoryMethod[] };
	service: {
		className: string;
		baseClass: string;
		methods: ServiceMethod[];
		/** The typed events its `create` / `update` / `delete` publish: the write events `emits:` names. */
		publishes: PublishedEvent[];
	};
	useCases: UseCase[];
	/** A part's place in its owner's create (PART-4). Present exactly on a part. */
	inOwnersCreate?: PartInCreate;
	/** The parts its create takes (PART-4). Present exactly on an owner that takes some. */
	createParts?: CreatePart[];
	/** One per use case but a declarative query (H-1). */
	commands: EntityCommand[];
	/** The export in `<entity>.commands.ts` that lists them. */
	commandsConst: string;
	/**
	 * The declaration that turned the write side off: no `create` / `update` / `delete` use case, route or
	 * provider, and no write on the service — `generate.writes: false`. Absent when the entity emits writes.
	 */
	writesDisabledBy?: YamlRef;
	/**
	 * The declaration that removed the `update` and `delete` use cases, routes and commands while `create` stays:
	 * `insert_only`. Absent otherwise, and when every write is off already.
	 */
	changesDisabledBy?: YamlRef;
	/** The declaration that turned the generated commands off — `generate.commands: false` (ID-1). Absent when it has them. */
	commandsDisabledBy?: YamlRef;
	/**
	 * The declaration that turned the service's lifecycle events off — `generate.lifecycle_events: false`, its own or
	 * the base's it is a kind of. Absent when its writes record them.
	 */
	lifecycleEventsDisabledBy?: YamlRef;
	/**
	 * The declaration that removed a base's own `create` use case, route and provider while its `update` / `delete`
	 * stay: the `discriminator:`, every kind of which has a child table (RFC-0006 §4.1). Absent otherwise.
	 */
	createDisabledBy?: YamlRef;
	http: {
		enabled: boolean;
		/** The declaration that turned HTTP off (`api: false` / `api: { enabled: false }`). */
		disabledBy?: YamlRef;
		routes: Route[];
		/** The `api.includes` keys this entity's own YAML declares. */
		includeRoutes: string[];
		/** The compiled allowlist paths — the whole-set pass attaches these. */
		includes?: { route: string; maxDepth: number; paths: { path: string; depth: number }[] }[];
		/** The generated allowlist constant's name. */
		includesConst: string;
		/** What the API document files the entity's operations under: its `plural:`. Present exactly when it has routes. */
		tag?: string;
		/**
		 * Under `http: hono`, the function in `<entity>.routes.ts` that builds its routes (H-1b). Present exactly when the
		 * entity has routes (`exposure(definition, 'rest')`).
		 */
		routesFunction?: string;
		/** Under `http: hono`, the function beside it that registers its OpenAPI operations (H-1b2); present with it. */
		registerPathsFunction?: string;
	};
}

/** The edge view. `id` is REL-1's own origin string. */
export interface RelationApiSurface {
	id: string;
	from: string;
	to: string;
	kind: RelationshipType | 'role' | 'junction' | 'inherits';
	inverseOf?: string;
	/**
	 * Where the YAML declares it: a `relationships:` / `roles:` key or `inherits:` of the `from` entity. Absent for a
	 * junction (its own file). Carried here because a relation need not generate a method to read it from: a
	 * `has_many` generates none (LAYER-1).
	 */
	declaredAt?: YamlRef;
	generates: MethodRef[];
	includeKeys: { table: string; key: string }[];
}

export interface ProjectApiSurface {
	entities: Record<string, EntityApiSurface>;
	relations: RelationApiSurface[];
	unmodelled: { name: string; kind: 'junction'; reason: string }[];
	warnings: string[];
}
