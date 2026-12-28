/**
 * The pattern-stack wiring composition (PW-3): one module per context, composed with `@pattern-stack/wiring`.
 *
 * A whole-set TypeScript emitter (the ADR-038 kind), run as the `entity new` post-step under `target.wiring: pattern-stack`.
 * It reads the class graph (PW-1, `src/derived/wiring/`) and writes:
 *
 * - `<modules_dir>/<context>/module.ts` per `context:` (d27, d29: the YAML says context, the code says module), and
 *   `<modules_dir>/module.ts` for the entities with none (module `entities`). Each exports `compose<Module>(deps)`,
 *   which builds every repository of the module first and then every service and its use cases (each entity's own
 *   `<entity>.wiring.ts` holds the constructor calls), and a `defineModule` manifest whose `dependsOn` is the modules
 *   whose repositories it takes;
 * - `<generated>/wiring.ts`: the registry (`ModuleApis`, `SystemApis`) and `createWiring`'s `defineModule`,
 *   `defineSystem` and `compose`, typed against it;
 * - `<generated>/composition.ts`: `MODULES`, every module's manifest, for the app's `compose.ts` (PW-4);
 * - `<generated>/openapi.ts`: `registerOpenApiSchemas(openApi)`, every entity's DTO schemas (PW-3b).
 *
 * Each module also exports its `<Context>Repositories` bundle (PW-3b, d27): one `<Entity>RepositoryPort` per entity,
 * the type a hand-written context service takes. The composed repositories are checked against it (`satisfies`).
 *
 * The only system pattern-stack wiring needs here is `database` (`{ db }`). Modules depend on each other one way: a cycle
 * between modules (the root module's included) is refused, naming it.
 */

import { writeRecorded } from '../../utils/written-files.js';
import { TOKEN_ENCRYPTION_KEY_ENV } from '../../../runtime/subsystems/auth/backends/encryption-key/env.js';
import fs from 'node:fs';
import path from 'node:path';

import { eavDefinitionOwner } from '../../derived/wiring/classes.js';
import { contextCycles } from '../../derived/wiring/order.js';
import { deriveProjectClassGraph } from '../../derived/wiring/project.js';
import { commandsDisabledBy, exposure } from '../../derived/api/exposure.js';
import { EAV_FIELD_VALUE_ENTITY, FIELD_VALUES_DEPS_FIELD, SYSTEM_DEPS_FIELD, servicesSystems } from '../../derived/wiring/classes.js';
import type { SystemDependency } from '../../derived/wiring/types.js';
import type { ProjectApiContext } from '../../derived/api/project.js';
import type { RoleSourceName } from '../../../runtime/access/names.js';
import {
	commandsConstName,
	routesFunctionName,
	registerPathsName,
	pascalCase,
	registerSchemasName,
	repositoriesBundleName,
	repositoryClassName,
	repositoryFactoryName,
	repositoryPortName,
	repositoryPropertyName,
	junctionServiceFactoryName,
	junctionServicePropertyName,
	serviceClassName,
	servicesFactoryName,
} from '../../derived/api/names.js';
import { junctionIdentity } from '../../emitters/relations/build-graph.js';
import { rowFor } from '../../utils/keyed-row.js';
import { anyTenantScoped } from '../../schema/tenancy.js';
import { junctionWiringFile } from '../../config/junction-naming.js';
import { camelCase, emittedDir } from '../../config/file-naming.js';
import { entityModuleNaming, entityRoutesFile, type EntityModuleNaming } from '../../config/module-tree.js';
import { generating } from '../../utils/generated-file.js';
import { relativeImport } from '../../utils/import-path.js';
import { JOBS_WORKER_ENV, type ProjectSetting } from '../../derived/settings/index.js';
import { jobsAgentWiring } from '../jobs/agent-wiring.js';
import { SETTINGS_FILE, settingsContent } from '../settings/emit-settings.js';
import { IDENTITY_ENTITIES, WORKSPACE_COMMAND_EFFECTS, WORKSPACE_EXPOSE, type WorkspaceFieldLimits } from '../../../runtime/subsystems/identity/names.js';
import { DATABASE_STEPS_FILE } from '../database/index.js';
import { HTTP_APP_FILE, HTTP_RENDERERS } from '../http/index.js';
import { HTTP_LAYERS, type PatternStackHttp } from '../../targets/http.js';
import { WAY_IN_RENDERERS, type WayInEntity, type WayInHandWritten, type WayInRenderer } from '../ways-in/index.js';
import { wayInRow } from '../../targets/ways-in.js';
import { describeEntities } from '../../derived/api/describe.js';
import { exposureIssues } from '../../derived/api/neighbours.js';
import { deriveEntityApiSurface } from '../../derived/api/entity.js';
import { projectEntityApiInputs } from '../../derived/api/project.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { WayIn } from '../../schema/expose.js';
import { FEEDS_FILE } from '../sync/routes.js';

/** The module name of the entities that declare no `context:`. */
export const ROOT_MODULE = 'entities';

/** Names a context's module can't take: the root module's, and the systems' (`database`). */
/** The `database` system's name: the one system every generated module uses (`{ db }`), and the app's `database.ts` defines. */
export const DATABASE_SYSTEM = 'database';

/** The names of the systems codegen generates (and the app's `database`): a module may not take one. */
export const GENERATED_SYSTEM_NAMES = [DATABASE_SYSTEM, 'settings', 'databaseSteps', 'access', 'jobs', 'events', 'integration', 'auth', 'connections', 'requester', 'jobDeps'] as const;

const RESERVED_MODULE_NAMES = new Set<string>([ROOT_MODULE, ...GENERATED_SYSTEM_NAMES]);

/** The files the composition writes under `paths.generated`; stale-files removes the same list on a switch to nest. */
export const COMPOSITION_GENERATED_FILES = {
	registry: 'wiring.ts',
	composition: 'composition.ts',
	openApi: 'openapi.ts',
	// H-1: the whole-set commands table.
	commands: 'commands.ts',
} as const;

/** The function `<generated>/openapi.ts` exports, which no entity's own register function may share a name with. */
const REGISTER_OPENAPI_SCHEMAS = 'registerOpenApiSchemas';

/**
 * What the composition imports from an entity's `<entity>.wiring.ts`: a context's module.ts the two factories and the
 * repository port, openapi.ts the schema registration. `wiringFilesBehind` checks a file exports every one.
 */
function wiringImports(entity: string): { module: string[]; openApi: string[] } {
	return {
		module: [repositoryFactoryName(entity), servicesFactoryName(entity), `type ${repositoryPortName(entity)}`],
		openApi: [registerSchemasName(entity)],
	};
}

/** The keys a module's API holds beside its entities: the repository bundle (PW-3b) and the junction services (PW-3c). */
const RESERVED_MODULE_KEYS = new Set(['repositories', 'junctions']);

/**
 * The names a module.ts's compose function can't give an entity's own local: the words JavaScript keeps, and the two
 * that function already has. Such an entity is held as `<name>_` there, which no entity's name can spell; the key the
 * module's API gives it is its name, as for any other.
 */
const TAKEN_LOCALS = new Set([
	'db',
	'deps',
	...`break case catch class const continue debugger default delete do else enum export extends false finally for function if
	import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements
	interface package private protected public await arguments eval`.split(/\s+/),
]);

/** The local a module.ts holds an entity's service and use cases in. */
function entityLocal(entity: string): string {
	const name = camelCase(entity);
	return TAKEN_LOCALS.has(name) ? `${name}_` : name;
}

/** An entity's entry of the object a compose function returns. */
function entityEntry(entity: string): string {
	const name = camelCase(entity);
	const local = entityLocal(entity);
	return local === name ? name : `${name}: ${local}`;
}

/** What a module.ts imports from a junction's `<junction>.wiring.ts`; `wiringFilesBehind` checks the same list. */
function junctionWiringImports(junction: string): string[] {
	return [repositoryFactoryName(junction), junctionServiceFactoryName(junction)];
}

/** What a module passes for each system a service or a use case takes, in the module's own scope. */
const SYSTEM_DEPS_VALUE: Record<SystemDependency, (installed: { events: boolean }) => string> = {
	db: () => 'db',
	// LAYER-3: the bus a service records its writes' lifecycle events on. None without the events subsystem.
	event_bus: ({ events }) => (events ? 'deps.events.bus' : 'null'),
	// S-1: the typed bus. An entity that publishes with no events subsystem is refused before this is asked.
	typed_event_bus: () => 'deps.events.typed',
};

/** `key: value`, or the shorthand when they are the same name. */
const property = (key: string, value: string): string => (key === value ? key : `${key}: ${value}`);

export interface CompositionInput {
	relations: ProjectApiContext['relations'];
	/** Absolute `paths.modules_dir`. */
	modulesDir: string;
	/** Absolute `paths.generated`. */
	generatedDir: string;
	/** The import specifier of `DrizzleClient` (`runtimeImport(mode, 'types/drizzle')`). */
	drizzleTypeImport: string;
	/** The import specifier of `OpenApiRegistry` (`openApiImport(mode)`). */
	openApiImport: string;
	/** The import specifier of the commands runtime (`runtimeImport(mode, 'commands')`): `CommandHttp`. */
	commandsImport: string;
	/** The banner every emitted file starts with (`CODEGEN_BANNER`). */
	banner: string;
	/** The `databaseSteps` system (DATABASE-1): the import specifier of `runtime/database-steps`. Null ⇒ a project with no entity yet. */
	databaseSteps?: { runtimeImport: string } | null;
	/**
	 * The `access` system (ACCESS-2a): written to `<generated>/access-system.ts` over `<generated>/permissions.ts`, listed
	 * in `SYSTEMS` and `SystemApis`. Every composition has it, an app with no `access:` block included: nothing is granted
	 * there, and it still answers so.
	 */
	access: CompositionAccessInput;
	/**
	 * The `events` system (S-1), when the events subsystem is installed: written to `<generated>/events-system.ts`,
	 * listed in `SYSTEMS` and `SystemApis`. Null ⇒ no events system: a service records no lifecycle events, and an entity
	 * that publishes a declared one (`emits:`) is refused, naming the install.
	 */
	events?: CompositionEventsInput | null;
	/**
	 * The `integration` system (S-3), when the integration subsystem is installed: written to
	 * `<generated>/integration-system.ts`, listed in `SYSTEMS` and `SystemApis`.
	 */
	integration?: CompositionIntegrationInput | null;
	/**
	 * The integrations (S-3), when providers serve a surface: the providers' and surfaces' adapters systems (written by
	 * `emitPatternStackIntegrations`, listed here in `SYSTEMS` and `SystemApis`) and the runs, which this emitter
	 * writes as the `integrations` module (it knows which module holds each entity's repository).
	 */
	integrations?: CompositionIntegrationsInput | null;
	/**
	 * The `auth` system (S-2), when the auth subsystem is installed: written to `<generated>/auth-system.ts`, listed in
	 * `SYSTEMS` and `SystemApis`. It reads the `auth` settings, so it needs `settings`.
	 */
	auth?: CompositionAuthInput | null;
	/**
	 * The `connections` system (S-2), when the auth-integrations starter is vendored: written to
	 * `<generated>/connections-system.ts`, listed after `auth`. Needs `auth` and a generated `connection` entity.
	 */
	connections?: CompositionConnectionsInput | null;
	/**
	 * Identity (ID-1), when installed: the `requester` system (`<generated>/requester-system.ts`) and the `workspaces`
	 * module (`<generated>/workspaces-module.ts`). Needs the identity context's `user`, `workspace` and `membership`.
	 */
	identity?: CompositionIdentityInput | null;
	/**
	 * The project's settings (SET-1): written to `<generated>/settings.ts` with the `settings` system, first in
	 * `SYSTEMS` (so a missing value fails compose before any other part is made), and `settings: Settings` in
	 * `SystemApis`. Null ⇒ no settings system.
	 */
	settings?: { settings: readonly ProjectSetting[]; runtimeImport: string } | null;
	/**
	 * The `jobs` system (J-1), when the jobs subsystem is installed: written to `<generated>/jobs-system.ts`, listed in
	 * `SYSTEMS` and `SystemApis`; and, when a job factory names a composition part, the `jobDeps` module that provides
	 * them (`<generated>/job-deps.ts`).
	 */
	jobs?: CompositionJobsInput | null;
	/**
	 * The HTTP layer (H-1b), when the target has one: `<generated>/http.ts` from its row in `HTTP_RENDERERS`, mounting
	 * each entity's routes (`<entity><routesFileSuffix>`, its `HTTP_LAYERS` row). Null ⇒ no HTTP.
	 */
	http?: CompositionHttpInput | null;
	/**
	 * The routes that connect an outside account (AUTH-2, `connectsOf`): `http.ts` mounts them over the `auth`,
	 * `connections` and `access` systems and each provider's strategy. Null ⇒ none. Needs `http` and `auth`.
	 */
	connect?: { /** `runtimeImport(mode, …)` of the layer's `connect.runtimeModule`. */ routesImport: string; providers: CompositionIntegrationsInput['connects'] } | null;
	/**
	 * The ways in this project generates (`projectWaysIn`, ADR-051). Each with a file of its own (tRPC, MCP) is written
	 * from its row in `WAY_IN_RENDERERS` and mounted by `<generated>/http.ts`, and `expose:` is checked against the list.
	 */
	waysIn: readonly WayIn[];
	/** The import specifier of a way in's runtime module (`runtimeImport(mode, module)`), and of `runtime/requester.ts`. */
	runtimeImport: (module: string) => string;
	/**
	 * The feeds' routes (SYNC-2), when an entity syncs and the target has them: `http.ts` mounts them over
	 * `<generated>/sync/feeds.ts` (which the sync post-step writes). They read the `sync` settings, so they need `settings`.
	 */
	sync?: { /** `runtimeImport(mode, …)` of the layer's `runtimeModule` (`SYNC_LAYERS`). */ routesImport: string; /** Whether a feed has custom fields, which its route reads from the database. */ customFields: boolean } | null;
	dryRun?: boolean;
}

/** The `access` system's input (ACCESS-2a): where roles come from, and the runtime's access entry. */
export interface CompositionAccessInput {
	/** `access.role_source`. */
	source: RoleSourceName;
	/** `runtimeImport(mode, 'access/index')`. */
	coreImport: string;
}

/** The module that holds the `access` system, beside `wiring.ts`. */
export const ACCESS_SYSTEM_FILE = 'access-system.ts';

/** The HTTP layer's composition (H-1b): which layer, its runtime entry, and the requester port's (WAYS-1). */
export interface CompositionHttpInput {
	name: PatternStackHttp;
	runtimeImport: string;
	/** `runtimeImport(mode, 'requester')`: `RequesterPort`, which an app without identity passes to `createApp`. */
	requesterImport: string;
}

/** The jobs subsystem's composition (J-1): the engine's entry, the job factories' dependencies, and the bridge. */
export interface CompositionJobsInput {
	/** The Nest-free jobs entry (`subsystemCoreImport(mode, 'jobs')`). */
	coreImport: string;
	/**
	 * Every `jobFactory` export under the jobs directory (the registry scan) and its dependencies: each one's name and
	 * the composition part it names (`injected<T>('<part>')`), or no part when it is written otherwise.
	 */
	factories: ReadonlyArray<{
		exportName: string;
		file: string;
		deps: ReadonlyArray<{ name: string; part?: string; unreadable?: string }>;
	}>;
	/** The bridge, when installed: the `events` system passes its drain to the bus. */
	bridge: { coreImport: string; registryFile: string } | null;
	/**
	 * `jobs.providers` (J-3 §1.7): each model provider's `model.<provider>` limiter, rated by its setting, and the
	 * per-run spend ceiling. Absent or empty: neither.
	 */
	modelProviders?: readonly string[];
	/**
	 * The job registry (`<generated>/jobs.ts`, `jobDefinitions`), built from the same scan as `factories`: the
	 * composition writes it beside `job-deps.ts`, so every command that writes one writes the other, and a factory the
	 * `jobDeps` module provides is always one the registry lists (review #985).
	 */
	registry: CompositionFile;
}

/** The modules that hold the `jobs` system and the `jobDeps` module, beside `wiring.ts` (J-1). */
export const JOBS_SYSTEM_FILE = 'jobs-system.ts';
export const JOB_DEPS_FILE = 'job-deps.ts';
/** The module that provides the job factories' dependencies (J-1). */
export const JOB_DEPS_MODULE = 'jobDeps';

/** The integrations' systems and runs (S-3, `planPatternStackIntegrations`). */
export interface CompositionIntegrationsInput {
	/** Absolute: where the `integrations` module goes. */
	moduleFile: string;
	/** The Nest-free integration entry. */
	coreImport: string;
	systems: Array<{ name: string; exportName: string; file: string; apiType: string }>;
	/** The providers a person connects (AUTH-2), in slug order, each with its system's name. */
	connects: Array<{ slug: string; system: string }>;
	runs: Array<{
		surface: string;
		entity: string;
		provider: string;
		adaptersSystem: string;
		adapterKey: string;
		sinkFile: string;
		sinkClass: string;
		repositoryFile: string;
		projectionType: string;
		emitter?: { file: string; className: string };
	}>;
}

/** The module the integration runs are composed in (S-3). */
export const INTEGRATIONS_MODULE = 'integrations';

/** The `events` system's settings and imports (S-1): from `codegen.config.yaml`'s `events:` block and the runtime mode. */
export interface CompositionEventsInput {
	backend: 'drizzle' | 'memory';
	multiTenant: boolean;
	listenNotify: boolean;
	/** The selected backend's module (`runtimeImport(mode, 'subsystems/events/event-bus.<backend>-backend')`). */
	backendImport: string;
	/** The Nest-free events entry (`subsystemCoreImport(mode, 'events')`). */
	coreImport: string;
	/** Absolute: the generated event files' directory (`TypedEventBus`, `eventRegistry`). */
	generatedEventsDir: string;
}

/** The module that holds the `events` system, beside `wiring.ts`. */
export const EVENTS_SYSTEM_FILE = 'events-system.ts';

/** The `integration` system's settings and imports (S-3): from `codegen.config.yaml`'s `integration:` block. */
export interface CompositionIntegrationInput {
	backend: 'drizzle' | 'memory';
	multiTenant: boolean;
	/** `integration.silent_source_minutes`, when it is written. */
	silentSourceMinutes?: number;
	/** The Nest-free integration entry (`subsystemCoreImport(mode, 'integration')`). */
	coreImport: string;
	/** A runtime file's import specifier in this project (`runtimeImport(mode, relpath)`), for the backend's files. */
	runtimeImport: (relpath: string) => string;
}

/** The module that holds the `integration` system, beside `wiring.ts`. */
export const INTEGRATION_SYSTEM_FILE = 'integration-system.ts';

/** The `auth` system's import (S-2): the Nest-free auth entry (`subsystemCoreImport(mode, 'auth')`). */
export interface CompositionAuthInput {
	coreImport: string;
}

/** The module that holds the `auth` system, beside `wiring.ts`. */
export const AUTH_SYSTEM_FILE = 'auth-system.ts';

/** The `connections` system's input (S-2): where the vendored starter's store is. */
export interface CompositionConnectionsInput {
	/** Absolute: the vendored `connections/connection-store.ts` (`createConnectionStore`, `ConnectionStore`). */
	storeFile: string;
}

/** The module that holds the `connections` system, beside `wiring.ts`. */
export const CONNECTIONS_SYSTEM_FILE = 'connections-system.ts';

/** Identity's input (ID-1): the Nest-free entry, each port's registry row (from `identity:`), the principal source. */
export interface CompositionIdentityInput {
	coreImport: string;
	workspaceFrom: string;
	resolver: string;
	cache: string;
	/** Absolute: the author's `identity/principal-source.ts` (`principalSource`). */
	principalSourceFile: string;
	/** The membership roles the rights table has (`ROLES`): `membership.yaml`'s `role` choices must be these. */
	roles: readonly string[];
}

export const REQUESTER_SYSTEM_FILE = 'requester-system.ts';
/** The `databaseSteps` system's file (DATABASE-1); the checks it asks are `database-steps.ts`, beside it. */
const DATABASE_STEPS_SYSTEM_FILE = 'database-steps-system.ts';
export const WORKSPACES_MODULE_FILE = 'workspaces-module.ts';
/** The module that holds the workspace operations (`app.module('workspaces').service`). */
export const WORKSPACES_MODULE = 'workspaces';
/** The context identity's entities live in, and so the module that holds their repositories. */
export const IDENTITY_CONTEXT = 'identity';

/** The entity the connection store reads and writes: the starter's `connection.yaml`. */
export const CONNECTION_ENTITY = 'connection';

/** Every generated system's file beside `wiring.ts`; stale-files removes each when its subsystem goes, or on a switch. */
export const GENERATED_SYSTEM_FILES = [
	SETTINGS_FILE,
	DATABASE_STEPS_SYSTEM_FILE,
	ACCESS_SYSTEM_FILE,
	JOBS_SYSTEM_FILE,
	JOB_DEPS_FILE,
	EVENTS_SYSTEM_FILE,
	INTEGRATION_SYSTEM_FILE,
	AUTH_SYSTEM_FILE,
	CONNECTIONS_SYSTEM_FILE,
	REQUESTER_SYSTEM_FILE,
	WORKSPACES_MODULE_FILE,
] as const;

export interface CompositionFile {
	path: string;
	content: string;
}

interface ModulePlan {
	/** The wiring name: `crm`, or `entities`. */
	name: string;
	file: string;
	entities: string[];
	/** The junctions whose ends are this module's entities (PW-3c). */
	junctions: JunctionPlan[];
}

interface JunctionPlan {
	name: string;
	plural: string;
	left: string;
	right: string;
}

export function planComposition(input: CompositionInput): CompositionFile[] {
	const { relations, modulesDir, generatedDir } = input;
	// ADR-051: refused here too, not only by the pre-flight, so no command writes a way in over a set that leaks into it.
	const leaks = exposureIssues(relations, input.waysIn);
	if (leaks.length > 0) throw new Error(`[codegen] expose: ${leaks.map((i) => i.message).join('\n')}`);
	const { graph, order } = deriveProjectClassGraph(relations);
	const partListsOf = new Map(
		projectEntityApiInputs(relations).map((i) => [i.definition.entity.name, deriveEntityApiSurface(i).createParts ?? []]),
	);

	const definitions = [...relations.definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	const moduleOf = new Map<string, string>();
	const plans = new Map<string, ModulePlan>();
	const contextOfModule = new Map<string, string>();
	for (const d of definitions) {
		const context = d.entity.context;
		const name = context ? camelCase(context) : ROOT_MODULE;
		if (context) {
			// A context's module name must be its own: not the root module's, not a system's, not another context's.
			if (RESERVED_MODULE_NAMES.has(name)) {
				throw new Error(
					`[codegen] wiring: pattern-stack: context '${context}' (entity '${d.entity.name}') would be the module '${name}', ` +
						`a name the composition reserves (${[...RESERVED_MODULE_NAMES].join(', ')}); rename the context`,
				);
			}
			const other = contextOfModule.get(name);
			if (other !== undefined && other !== context) {
				throw new Error(
					`[codegen] wiring: pattern-stack: contexts '${other}' and '${context}' would both be the module '${name}'; rename one`,
				);
			}
			contextOfModule.set(name, context);
		}
		const file = context
			? path.join(modulesDir, emittedDir(context), 'module.ts')
			: path.join(modulesDir, 'module.ts');
		// The module's API keys each entity by its camelCase name beside `repositories` (the bundle, PW-3b) and
		// `junctions` (PW-3c).
		if (RESERVED_MODULE_KEYS.has(camelCase(d.entity.name))) {
			throw new Error(
				`[codegen] wiring: pattern-stack: entity '${d.entity.name}' would be the key '${camelCase(d.entity.name)}' in module ` +
					`'${name}', which the module's API reserves (${[...RESERVED_MODULE_KEYS].join(', ')}); rename the entity`,
			);
		}
		// openapi.ts imports each entity's register function beside its own `registerOpenApiSchemas`.
		if (registerSchemasName(d.entity.name) === REGISTER_OPENAPI_SCHEMAS) {
			throw new Error(
				`[codegen] wiring: pattern-stack: entity '${d.entity.name}' would export '${REGISTER_OPENAPI_SCHEMAS}', the ` +
					`function <generated>/openapi.ts declares; rename the entity`,
			);
		}
		const plan = plans.get(name) ?? { name, file, entities: [], junctions: [] };
		plan.entities.push(d.entity.name);
		plans.set(name, plan);
		moduleOf.set(d.entity.name, name);
	}
	// PW-3c: a junction is composed in the module of the parents that fan out to it (`expose_on_parent`), its left
	// end's when both or neither do. Its service takes both ends' repositories, so a junction both parents use across
	// two modules makes them depend on each other: refused below, as a module cycle.
	const ownerModule = new Map(moduleOf);
	const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
	const usersOf = (junction: string): string[] => [
		...new Set(
			graph.edges
				.filter((e) => e.reason === 'junction_fan_out' && e.toOwner === junction)
				.map((e) => moduleOf.get(nodeById.get(e.from)?.owner ?? ''))
				.filter((m): m is string => m !== undefined),
		),
	];
	const junctionPlans = relations.junctions
		.filter((j) => j.between.length === 2)
		.map((j) => ({ ...junctionIdentity(j), left: j.between[0]!, right: j.between[1]! }))
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const j of junctionPlans) {
		if (!moduleOf.has(j.left)) throw new Error(`[codegen] wiring: junction '${j.name}' names '${j.left}', which has no entity YAML in the set`);
		const users = usersOf(j.name);
		const module = users.length === 1 ? users[0]! : moduleOf.get(j.left)!;
		plans.get(module)!.junctions.push({ name: j.name, plural: j.plural, left: j.left, right: j.right });
		ownerModule.set(j.name, module);
	}
	// Modules depend on each other one way (wiring orders them, and each module's type names the others'). The check
	// runs over the modules this composition builds (`ownerModule`): an entity with no `context:` is in `entities`, and
	// each junction is in the module the placement above chose, so neither is a pass-through.
	const moduleCycles = contextCycles(graph, (owner) => ownerModule.get(owner));
	if (moduleCycles.length > 0) {
		// A junction is named only when the cycle needs it: without its edges, the modules no longer form a cycle.
		const withoutJunction = (junction: string) => {
			const ids = new Set(graph.nodes.filter((n) => n.owner === junction).map((n) => n.id));
			return { nodes: graph.nodes, edges: graph.edges.filter((e) => !ids.has(e.from) && e.toOwner !== junction) };
		};
		const causing = junctionPlans
			.filter((j) => moduleOf.get(j.left) !== moduleOf.get(j.right))
			.filter((j) => contextCycles(withoutJunction(j.name), (owner) => ownerModule.get(owner)).length === 0)
			.map((j) => j.name);
		throw new Error(
			`[codegen] wiring: pattern-stack composes one module per context, and modules must depend on each other one way; ` +
				`these depend on each other in a cycle: ${moduleCycles.map((c) => c.join(' → ')).join('; ')}` +
				(causing.length > 0
					? ` (a junction across two modules makes them depend on each other: ${causing.join(', ')})`
					: ''),
		);
	}

	const blockOf = new Map(definitions.map((d) => [d.entity.name, d.entity]));
	const wiringFile = (entity: string) => entityModuleNaming(blockOf.get(entity)!, modulesDir).wiringFile;
	const junctionWiringFileOf = (j: JunctionPlan) => junctionWiringFile(j.name, modulesDir);

	const registryFile = path.join(generatedDir, COMPOSITION_GENERATED_FILES.registry);
	const eventsSystemFile = path.join(generatedDir, EVENTS_SYSTEM_FILE);
	const identityPlan = input.identity
		? planIdentity(input, definitions, moduleOf, plans, (e) => entityModuleNaming(blockOf.get(e)!, modulesDir))
		: null;
	if (identityPlan && plans.has(WORKSPACES_MODULE)) {
		throw new Error(
			"[codegen] wiring: pattern-stack: a context named 'workspaces' would share its module's name with identity's " +
				'`workspaces` module (ID-1); rename the context',
		);
	}
	const connectionsPlan = input.connections
		? planConnections(input, definitions.find((d) => d.entity.name === CONNECTION_ENTITY), wiringFile)
		: null;
	const relationsFile = path.join(generatedDir, 'relations.ts');
	const files: CompositionFile[] = [];

	for (const plan of plans.values()) {
		const own = new Set(plan.entities);
		const repoVar = (entity: string) => `${camelCase(entity)}Repository`;
		const dependsOn = new Set<string>();
		// What a class of this module takes from another module's repositories.
		const repoRef = (entity: string): string => {
			if (own.has(entity)) return repoVar(entity);
			const other = moduleOf.get(entity);
			if (!other) throw new Error(`[codegen] wiring: '${entity}' is composed but has no entity YAML in the set`);
			dependsOn.add(other);
			return `deps.${other}.repositories.${camelCase(entity)}`;
		};
		// LAYER-3: every service records its writes on the `events` system's bus, when it is installed.
		const publishes = (entity: string) =>
			graph.nodes.some((n) => n.owner === entity && n.role === 'service' && n.systems.includes('typed_event_bus'));
		const usesEvents = Boolean(input.events);
		const systemValue = (s: SystemDependency) => property(SYSTEM_DEPS_FIELD[s], SYSTEM_DEPS_VALUE[s]({ events: usesEvents }));
		if (!input.events && plan.entities.some(publishes)) {
			throw new Error(
				`[codegen] wiring: pattern-stack: ${plan.entities.filter(publishes).join(', ')} publish events (\`emits:\`), and ` +
					`the events subsystem isn't installed: run \`codegen subsystem install events\`.`,
			);
		}
		// EAV: a class that takes another entity's service (FieldValueService), built before it.
		const serviceRef = (entity: string): string => {
			if (own.has(entity)) return `${entityLocal(entity)}.service`;
			const other = moduleOf.get(entity);
			if (!other) throw new Error(`[codegen] wiring: '${entity}' is composed but has no entity YAML in the set`);
			dependsOn.add(other);
			return `deps.${other}.${camelCase(entity)}.service`;
		};
		const takesFieldValues = (from: string) =>
			graph.edges.some((e) => e.from === from && e.reason === 'eav_field_values' && e.toOwner === EAV_FIELD_VALUE_ENTITY);

		// Phase 1: repositories, in the class graph's order (a base before its child). An EAV entity's repository takes
		// FieldValueService, so it waits for it (the build order below).
		const repositoryLines: { node: string; line: string }[] = [];
		for (const node of order) {
			if (node.role !== 'repository' || node.ownerKind !== 'entity' || !own.has(node.owner)) continue;
			const base = graph.edges.find((e) => e.from === node.id && e.reason === 'inherits');
			const args = [
				'db',
				...(base ? [repoRef(base.toOwner)] : []),
				...(takesFieldValues(node.id) ? [serviceRef(EAV_FIELD_VALUE_ENTITY)] : []),
			];
			repositoryLines.push({ node: node.id, line: `  const ${repoVar(node.owner)} = ${repositoryFactoryName(node.owner)}(${args.join(', ')});` });
		}
		// PW-3c: each junction's repository, then its service over both ends' repositories (the ends' services take it).
		for (const j of plan.junctions) {
			repositoryLines.push({ node: repositoryClassName(j.name), line: `  const ${repoVar(j.name)} = ${repositoryFactoryName(j.name)}(db);` });
		}
		const junctionLines = plan.junctions.map((j) => ({
			node: serviceClassName(j.name),
			line:
				`  const ${junctionServicePropertyName(j.name)} = ${junctionServiceFactoryName(j.name)}({ repository: ${repoVar(j.name)}, ` +
				`left: ${repoRef(j.left)}, right: ${repoRef(j.right)}, ${systemValue('event_bus')} });`,
		}));
		const ownJunctions = new Set(plan.junctions.map((j) => j.name));

		// Phase 2: each entity's service and use cases. A service takes its own repository (LAYER-1); an EAV value
		// table's also takes its definition entity's, and a junction's parent each junction service it fans out to.
		const serviceLines: { node: string; line: string }[] = [];
		for (const entity of plan.entities) {
			const service = graph.nodes.find((n) => n.owner === entity && n.role === 'service');
			if (!service) throw new Error(`[codegen] wiring: '${entity}' has no service in the class graph`);
			const fannedOut = graph.edges.filter((e) => e.from === service.id && e.reason === 'junction_fan_out');
			for (const e of fannedOut) {
				// Every junction an entity fans out to is its own module's (a cross-module one is refused above as a cycle).
				if (!ownJunctions.has(e.toOwner)) {
					throw new Error(`[codegen] wiring: '${entity}' fans out to junction '${e.toOwner}', which module '${plan.name}' does not compose`);
				}
			}
			// EAV: the service takes FieldValueService; and each system the service or a use case takes is a field, named
			// by the same table the template declares them from.
			const eav = takesFieldValues(service.id);
			const eavDefinition = eavDefinitionOwner(graph, entity);
			const fields = [
				`repository: ${repoVar(entity)}`,
				...(eav ? [`${FIELD_VALUES_DEPS_FIELD}: ${serviceRef(EAV_FIELD_VALUE_ENTITY)}`] : []),
				...servicesSystems(graph, entity).map(systemValue),
				...(eavDefinition === null ? [] : [`${repositoryPropertyName(eavDefinition)}: ${repoRef(eavDefinition)}`]),
				...fannedOut.map((e) => `${junctionServicePropertyName(e.toOwner)}: ${junctionServicePropertyName(e.toOwner)}`),
				// PART-4: an owner's create use case takes the service of each part its body takes.
				...(partListsOf.get(entity) ?? []).map((part) => `${part.property}: ${serviceRef(part.entity)}`),
			];
			serviceLines.push({
				node: service.id,
				line: `  const ${entityLocal(entity)} = ${servicesFactoryName(entity)}({ ${fields.join(', ')} });`,
			});
		}
		const buildLines = buildOrder([...repositoryLines, ...junctionLines, ...serviceLines], graph);

		const otherModules = [...dependsOn].sort();
		const moduleType = `${pascalCase(plan.name)}Module`;
		const bundleType = repositoriesBundleName(plan.name);
		const imports = [
			`import type { DrizzleClient } from '${input.drizzleTypeImport}';`,
			`import type { Relations } from '${relativeImport(plan.file, relationsFile)}';`,
			`import { defineModule } from '${relativeImport(plan.file, registryFile)}';`,
			...(usesEvents ? [`import type { EventsApi } from '${relativeImport(plan.file, eventsSystemFile)}';`] : []),
			...otherModules.map(
				(m) => `import type { ${pascalCase(m)}Module } from '${relativeImport(plan.file, plans.get(m)!.file)}';`,
			),
			...plan.entities.map(
				(e) =>
					`import { ${wiringImports(e).module.join(', ')} } from '${relativeImport(plan.file, wiringFile(e))}';`,
			),
			...plan.junctions.map(
				(j) =>
					`import { ${junctionWiringImports(j.name).join(', ')} } from '${relativeImport(plan.file, junctionWiringFileOf(j))}';`,
			),
		];
		const depsType = [
			`${DATABASE_SYSTEM}: { db: DrizzleClient<Relations> }`,
			...(usesEvents ? ['events: EventsApi'] : []),
			...otherModules.map((m) => `${m}: ${pascalCase(m)}Module`),
		].join('; ');
		const content = `${input.banner}
/**
 * The ${plan.name} module (PW-3): ${plan.entities.join(', ')}, composed with no DI container.
 * Every repository first, then each junction's service, then every service and its use cases (a junction's service
 * takes both ends' repositories, and each end's service the junction's). An EAV entity's repository comes after the
 * FieldValueService it takes.
 */
${imports.join('\n')}

/** The ${plan.name} module's repositories, one port per entity: what a hand-written context service takes (d27). */
export interface ${bundleType} {
${plan.entities.map((e) => `  ${camelCase(e)}: ${repositoryPortName(e)};`).join('\n')}
}

export function compose${pascalCase(plan.name)}(deps: { ${depsType} }) {
  const { db } = deps.${DATABASE_SYSTEM};
${buildLines.join('\n')}
  return {
    repositories: { ${plan.entities.map((e) => `${camelCase(e)}: ${repoVar(e)}`).join(', ')} } satisfies ${bundleType},
${plan.junctions.length > 0 ? `    junctions: { ${plan.junctions.map((j) => `${camelCase(j.name)}: ${junctionServicePropertyName(j.name)}`).join(', ')} },\n` : ''}${plan.entities.map((e) => `    ${entityEntry(e)},`).join('\n')}
  };
}

export type ${moduleType} = ReturnType<typeof compose${pascalCase(plan.name)}>;

export const ${plan.name}Module = defineModule({
  name: '${plan.name}',
  kind: 'stateful',
  dependsOn: [${otherModules.map((m) => `'${m}'`).join(', ')}],
  uses: [${[DATABASE_SYSTEM, ...(usesEvents ? ['events'] : [])].map((n) => `'${n}'`).join(', ')}],
  create: (deps) => compose${pascalCase(plan.name)}(deps),
});
`;
		files.push({ path: plan.file, content });
	}

	const names = [...plans.keys()].sort();
	const integrationsModule = input.integrations ? integrationsModuleFile(input, plans, moduleOf, registryFile) : null;
	if (integrationsModule) files.push({ path: integrationsModule.file, content: integrationsModule.content });
	// The systems codegen generates, in order: each is imported by the registry (its API type, its `SystemApis` key)
	// and by composition.ts (its manifest, in `SYSTEMS`), and its file is written. One list, so a new system is a row.
	const systems = generatedSystems(input, registryFile, eventsSystemFile, connectionsPlan, identityPlan);
	// J-1: the job factories' dependencies, each a composition part (a module, or a system from the same list as
	// `SystemApis` and `SYSTEMS`); the module that provides them, when any is named.
	const jobDeps = input.jobs
		? jobDepsModuleFile(input, {
				modules: [...names, ...(integrationsModule ? [INTEGRATIONS_MODULE] : [])],
				systems: [DATABASE_SYSTEM, ...systems.map((sys) => sys.key)],
				registryFile,
			})
		: null;
	files.push({
		path: registryFile,
		content: `${input.banner}
/**
 * The pattern-stack wiring registry (PW-3): every module and system by name, and the wiring typed against it
 * (\`@pattern-stack/wiring\`). A manifest that uses something it didn't declare is a type error.
 */
import { createWiring } from '@pattern-stack/wiring';
import type { DrizzleClient } from '${input.drizzleTypeImport}';
import type { Relations } from './relations';
${systems.map((s) => `import type { ${s.apiType} } from '${s.apiTypeImport}';\n`).join('')}${jobDeps ? `import type { JobDepsModule } from './${JOB_DEPS_FILE.replace(/\.ts$/, '')}';\n` : ''}${identityPlan ? `import type { WorkspacesModule } from './${WORKSPACES_MODULE_FILE.replace(/\.ts$/, '')}';\n` : ''}${names.map((n) => `import type { ${pascalCase(n)}Module } from '${relativeImport(registryFile, plans.get(n)!.file)}';`).join('\n')}
${integrationsModule ? `import type { IntegrationsModule } from '${relativeImport(registryFile, integrationsModule.file)}';\n` : ''}
export interface ModuleApis {
${names.map((n) => `  ${n}: ${pascalCase(n)}Module;`).join('\n')}
${integrationsModule ? `  ${INTEGRATIONS_MODULE}: IntegrationsModule;\n` : ''}${identityPlan ? `  ${WORKSPACES_MODULE}: WorkspacesModule;\n` : ''}${jobDeps ? `  ${JOB_DEPS_MODULE}: JobDepsModule;\n` : ''}}

export interface SystemApis {
  ${DATABASE_SYSTEM}: { db: DrizzleClient<Relations> };
${systems.map((s) => `  ${s.key}: ${s.apiType};\n`).join('')}}

export const { defineModule, defineSystem, compose } = createWiring<ModuleApis, SystemApis>();
`,
	});
	const compositionFile = path.join(generatedDir, COMPOSITION_GENERATED_FILES.composition);
	files.push({
		path: compositionFile,
		content: `${input.banner}
/**
 * Every generated module's manifest (PW-3), and the systems codegen generates (\`settings\`, \`access\`, and \`events\`,
 * \`integration\`, \`auth\`, \`connections\` and the integrations' when installed), for the app's \`compose.ts\`:
 * \`compose({ systems: [databaseSystem(), ...SYSTEMS], modules: MODULES })\`.
 */
${systems.map((s) => `import { ${s.exportName} } from '${relativeImport(compositionFile, s.file)}';\n`).join('')}${jobDeps ? `import { jobDepsModule } from './${JOB_DEPS_FILE.replace(/\.ts$/, '')}';\n` : ''}${identityPlan ? `import { workspacesModule } from './${WORKSPACES_MODULE_FILE.replace(/\.ts$/, '')}';\n` : ''}${integrationsModule ? `import { integrationsModule } from '${relativeImport(compositionFile, integrationsModule.file)}';\n` : ''}${names.map((n) => `import { ${n}Module } from '${relativeImport(compositionFile, plans.get(n)!.file)}';`).join('\n')}

export const SYSTEMS = [${systems.map((s) => s.exportName).join(', ')}] as const;

export const MODULES = [${[...names.map((n) => `${n}Module`), ...(integrationsModule ? ['integrationsModule'] : []), ...(identityPlan ? ['workspacesModule'] : []), ...(jobDeps ? ['jobDepsModule'] : [])].join(', ')}] as const;
`,
	});
	// H-1: every entity's commands, each re-targeted onto the composed app: the one table HTTP, MCP and a CLI read.
	const commandsFile = path.join(generatedDir, COMPOSITION_GENERATED_FILES.commands);
	const commandsOf = (e: string) => entityModuleNaming(blockOf.get(e)!, modulesDir).commandsFile;
	// ID-1: an entity whose generated commands are off (`commandsDisabledBy`, the derivation's one owner) has no entry.
	const withCommands = (e: string) => !commandsDisabledBy(relations.definitions.get(e)!);
	const allEntities = [...plans.values()]
		.flatMap((p) => p.entities.filter(withCommands).map((e) => ({ entity: e, module: p.name })))
		.sort((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0));
	// The hand-written lists the table joins, one row each: identity's workspace operations (ID-1b), when composed.
	const handWritten: HandWrittenCommands[] = identityPlan ? [identityCommands(identityPlan, input.identity!)] : [];
	files.push({
		path: commandsFile,
		content: `${input.banner}
/**
 * Every command the app answers (H-1): each entity's use cases, as every way in calls them (HTTP, MCP tools, a CLI).
 * A command takes the composed app and reaches its use cases through its context's module. Call one with
 * \`invokeCommand(command, app, input, ctx)\`, which checks the input first.${handWritten.map((h) => `\n * ${h.doc}`).join('')}
 */
import type { Wired } from '@pattern-stack/wiring';
import { allOnApis, type Command } from '@pattern-stack/wiring/commands';
import type { CommandExpose, CommandHttp } from '${input.commandsImport}';
import type { ModuleApis, SystemApis } from './wiring';
${[
	...allEntities.map(({ entity }) => `import { ${commandsConstName(entity)} } from '${relativeImport(commandsFile, commandsOf(entity))}';`),
	...handWritten.flatMap((h) => h.imports),
].join('\n')}

/** The composed app, as \`compose\` returns it. */
export type App = Wired<ModuleApis, SystemApis>;

/** A command in the table; a hand-written one also carries its HTTP binding, and where else it is offered. */
export type AppCommand = Command<App> & { readonly http?: CommandHttp; readonly expose?: CommandExpose };
${handWritten.map((h) => `\n/** ${h.about} */\nexport const ${h.listConst} = ${h.list};\n`).join('')}
/** Each with its input and result typed loosely; an entity's own list (\`<entity>.commands.ts\`) keeps them exact. */
export const COMMANDS: readonly AppCommand[] = [
${[
	...allEntities.map(({ entity, module }) => `  ...allOnApis(${commandsConstName(entity)}, (app: App) => app.module('${module}').${camelCase(entity)}.useCases),`),
	...handWritten.map((h) => `  ...allOnApis(${h.listConst}, (app: App) => ${h.apis}),`),
].join('\n')}
];

/** A command by name (\`contact create\`), or undefined. */
export function commandNamed(name: string): AppCommand | undefined {
  return COMMANDS.find((c) => c.name === name);
}
`,
	});
	// ADR-051: each way in with a file of its own, over the entities exposed to it and the hand-written commands that name it.
	const surfaces = new Map(projectEntityApiInputs(relations).map((i) => [i.definition.entity.name, deriveEntityApiSurface(i)]));
	const waysInFiles = input.waysIn.flatMap((way) => {
		const row = wayInRow(way);
		return row.file === null ? [] : [{ way, row, path: path.join(generatedDir, row.file) }];
	});
	for (const { way, row, path: file } of waysInFiles) {
		// Its mount is a path of its own: an entity routed there would answer its calls.
		const sitting = definitions.find((d) => exposure(d, 'rest').exposed && surfaces.get(d.entity.name)!.http.routes.some((r) => r.path === row.mountPath));
		if (sitting) {
			throw new Error(`[codegen] ${row.label}: it is mounted at '${row.mountPath}', where entity '${sitting.entity.name}' has its routes; give the entity another plural`);
		}
		const descriptions = describeEntities(relations, (d) => exposure(d, way).exposed);
		const entities = definitions
			.filter((d) => exposure(d, way).exposed)
			.map(({ entity: { name } }): WayInEntity => {
				const surface = surfaces.get(name)!;
				return {
					entity: name,
					plural: surface.plural,
					module: moduleOf.get(name)!,
					key: camelCase(name),
					commandsConst: surface.commandsConst,
					commandsImport: relativeImport(file, commandsOf(name)),
					commands: surface.commands,
					createParts: surface.createParts ?? [],
					description: descriptions.get(name)!,
				};
			});
		files.push({
			path: file,
			content: rowFor<string, WayInRenderer>('generate', WAY_IN_RENDERERS, way).file({
				banner: input.banner,
				runtimeImport: input.runtimeImport(row.runtimeModule!),
				commandRuntimeImport: input.runtimeImport('commands'),
				commandsImport: `./${COMPOSITION_GENERATED_FILES.commands.replace(/\.ts$/, '')}`,
				requesterImport: input.runtimeImport('requester'),
				openApiImport: input.openApiImport,
				paginationImport: input.runtimeImport('http/pagination'),
				workspaceImport: identityPlan ? `./${REQUESTER_SYSTEM_FILE.replace(/\.ts$/, '')}` : null,
				entities,
				handWritten: handWritten.map((h) => ({ listConst: h.listConst, apis: h.apis, offered: h.offeredTo(way) })).filter((h) => h.offered.length > 0),
			}),
		});
	}
	if (input.http) {
		// H-1b: every entity exposed to REST mounts its routes.
		const layer = HTTP_LAYERS[input.http.name];
		const httpFile = path.join(generatedDir, HTTP_APP_FILE);
		const routed = definitions
			.filter((d) => exposure(d, 'rest').exposed)
			.map((d) => {
				const e = d.entity.name;
				const module = moduleOf.get(e)!;
				return {
					module,
					key: camelCase(e),
					routesFunction: routesFunctionName(e),
					registerPathsFunction: registerPathsName(e),
					routesImport: relativeImport(httpFile, entityRoutesFile(entityModuleNaming(blockOf.get(e)!, modulesDir).moduleDir, e, layer.routesFileSuffix)),
				};
			});
		files.push({
			path: httpFile,
			content: HTTP_RENDERERS[input.http.name].appFile({
				integration: Boolean(input.integration),
				banner: input.banner,
				entities: routed,
				runtimeImport: input.http.runtimeImport,
				openApiImport: input.openApiImport,
				connect: input.connect && input.auth ? { ...input.connect, coreImport: input.auth.coreImport } : null,
				sync: input.sync ? { ...input.sync, feedsImport: `./sync/${FEEDS_FILE.replace(/\.ts$/, '')}` } : null,
				requester: identityPlan
					? { from: 'system' }
					: {
							from: 'option',
							portImport: input.http.requesterImport,
							routed: definitions.filter((d) => input.waysIn.some((way) => exposure(d, way).exposed)).map((d) => d.entity.name),
						},
				waysIn: waysInFiles.map(({ row }) => ({ handlerFunction: row.handlerFunction!, handlerImport: `./${row.file!.replace(/\.ts$/, '')}`, mountPath: row.mountPath! })),
			}),
		});
	}
	const openApiFile = path.join(generatedDir, COMPOSITION_GENERATED_FILES.openApi);
	// Only what the document describes: an entity with no REST has no route to show its schemas on.
	const entities = definitions.filter((d) => exposure(d, 'rest').exposed).map((d) => d.entity.name);
	files.push({
		path: openApiFile,
		content: `${input.banner}
/**
 * The DTO schemas of every entity exposed to REST (PW-3b), registered as the Nest modules' constructors register them. An HTTP layer, or a
 * script that writes the OpenAPI document, calls this once before \`openApi.build()\`.
 */
import type { OpenApiRegistry } from '${input.openApiImport}';
${entities.map((e) => `import { ${wiringImports(e).openApi.join(', ')} } from '${relativeImport(openApiFile, wiringFile(e))}';`).join('\n')}

export function ${REGISTER_OPENAPI_SCHEMAS}(openApi: OpenApiRegistry): void {
${entities.map((e) => `  ${registerSchemasName(e)}(openApi);`).join('\n')}
}
`,
	});
	for (const s of systems) if (s.content !== null) files.push({ path: s.file, content: s.content });
	if (jobDeps) files.push({ path: jobDeps.file, content: jobDeps.content });
	if (identityPlan) {
		const moduleFile = path.join(generatedDir, WORKSPACES_MODULE_FILE);
		files.push({ path: moduleFile, content: workspacesModuleContent(input.identity!, identityPlan, moduleFile, input.banner, input.drizzleTypeImport) });
	}
	if (input.jobs) files.push(input.jobs.registry);
	return files;
}

/** A system codegen generates, beside `wiring.ts`: its key in `SystemApis`, its API type, its manifest and file. */
interface GeneratedSystem {
	key: string;
	apiType: string;
	/** The API type's import specifier, from `wiring.ts`: the system's own file's, unless it is a runtime type. */
	apiTypeImport: string;
	exportName: string;
	file: string;
	/** The file's content; null when another step writes it. */
	content: string | null;
}

/** The systems codegen generates for this input, in `SYSTEMS` order: settings (SET-1), access (ACCESS-2a), events (S-1), integration (S-3), auth and connections (S-2), the integrations' (S-3b). */
function generatedSystems(
	input: CompositionInput,
	registryFile: string,
	eventsSystemFile: string,
	connectionsPlan: ConnectionsPlan | null,
	identityPlan: IdentityPlan | null,
): GeneratedSystem[] {
	const integrationFile = path.join(input.generatedDir, INTEGRATION_SYSTEM_FILE);
	const authFile = path.join(input.generatedDir, AUTH_SYSTEM_FILE);
	const connectionsFile = path.join(input.generatedDir, CONNECTIONS_SYSTEM_FILE);
	const settingsFile = path.join(input.generatedDir, SETTINGS_FILE);
	const databaseStepsFile = path.join(input.generatedDir, DATABASE_STEPS_SYSTEM_FILE);
	const jobsFile = path.join(input.generatedDir, JOBS_SYSTEM_FILE);
	const requesterFile = path.join(input.generatedDir, REQUESTER_SYSTEM_FILE);
	const accessFile = path.join(input.generatedDir, ACCESS_SYSTEM_FILE);
	const from = (file: string) => relativeImport(registryFile, file);
	return [
		// SET-1: the settings, checked before the build; every other system may read them.
		...(input.settings
			? [{ key: 'settings', apiType: 'Settings', apiTypeImport: from(settingsFile), exportName: 'settingsSystem', file: settingsFile, content: settingsContent(input.settings.settings, input.settings.runtimeImport, input.banner) }]
			: []),
		// DATABASE-1: at start, whether the database is as generated. It asks `<generated>/database-steps.ts`'s checks.
		...(input.databaseSteps
			? [{ key: 'databaseSteps', apiType: 'DatabaseStepsApi', apiTypeImport: from(databaseStepsFile), exportName: 'databaseStepsSystem', file: databaseStepsFile, content: databaseStepsSystemContent(input.databaseSteps.runtimeImport, input.drizzleTypeImport, input.banner) }]
			: []),
		// ACCESS-2a: a requester's roles into its grants, for whatever resolves the requester.
		{ key: 'access', apiType: 'GrantResolver', apiTypeImport: input.access.coreImport, exportName: 'accessSystem', file: accessFile, content: accessSystemContent(input.access, anyTenantScoped(input.relations.definitions.values()), input.banner) },
		// J-1: the jobs engine; the events system's drain starts runs through it, so it comes first.
		...(input.jobs
			? [{ key: 'jobs', apiType: 'JobsApi', apiTypeImport: from(jobsFile), exportName: 'jobsSystem', file: jobsFile, content: jobsSystemContent(input.jobs, input.settings, input.banner) }]
			: []),
		...(input.events
			? [{ key: 'events', apiType: 'EventsApi', apiTypeImport: from(eventsSystemFile), exportName: 'eventsSystem', file: eventsSystemFile, content: eventsSystemContent(input.events, eventsSystemFile, input.banner, input.jobs?.bridge ?? null) }]
			: []),
		...(input.integration
			? [{ key: 'integration', apiType: 'IntegrationApi', apiTypeImport: from(integrationFile), exportName: 'integrationSystem', file: integrationFile, content: integrationSystemContent(input.integration, input.banner) }]
			: []),
		// S-2: auth (the key, the OAuth state, the callback URL), then the starter's connection store, which encrypts with it.
		...(input.auth
			? [{ key: 'auth', apiType: 'AuthApi', apiTypeImport: from(authFile), exportName: 'authSystem', file: authFile, content: authSystemContent(input.auth, input.banner) }]
			: []),
		...(connectionsPlan
			? [{ key: 'connections', apiType: 'ConnectionStore', apiTypeImport: from(connectionsPlan.storeFile), exportName: 'connectionsSystem', file: connectionsFile, content: connectionsSystemContent(connectionsPlan, connectionsFile, input.banner) }]
			: []),
		// ID-1: who a request is and in which workspace (the requester port, `runAs`, the cache).
		...(identityPlan
			? [{ key: 'requester', apiType: 'RequesterApi', apiTypeImport: from(requesterFile), exportName: 'requesterSystem', file: requesterFile, content: requesterSystemContent(input.identity!, identityPlan, requesterFile, input.banner) }]
			: []),
		// S-3b: each provider's and adapter set's system, which `emitPatternStackIntegrations` writes.
		...(input.integrations?.systems ?? []).map((s) => ({
			key: s.name,
			apiType: s.apiType,
			apiTypeImport: from(s.file),
			exportName: s.exportName,
			file: s.file,
			content: null,
		})),
	];

}

/** The `databaseSteps` system (DATABASE-1): it holds nothing; its start asks the catalog once and logs what is missing. */
function databaseStepsSystemContent(runtimeImport: string, drizzleTypeImport: string, banner: string): string {
	return `${banner}
/**
 * The \`databaseSteps\` system (DATABASE-1): when the app starts it asks whether its database is the one it was generated
 * for, and logs an error naming what is missing and the command that fixes it. It is not awaited, so a start is neither
 * delayed nor failed by it. What it asks is \`./database-steps\`.
 */
import { sql } from 'drizzle-orm';
import type { DrizzleClient } from '${drizzleTypeImport}';
import { reportDatabaseGaps } from '${runtimeImport}';
import { DATABASE_CHECKS } from './${DATABASE_STEPS_FILE.replace(/\.ts$/, '')}';
import { defineSystem } from './wiring';

export interface DatabaseStepsApi {
  readonly db: DrizzleClient;
}

export const databaseStepsSystem = defineSystem({
  name: 'databaseSteps',
  uses: ['database'],
  create: ({ database }): DatabaseStepsApi => ({ db: database.db }),
  start: ({ db }) => {
    void reportDatabaseGaps(async (text) => (await db.execute<globalThis.Record<string, unknown>>(sql.raw(text))).rows, DATABASE_CHECKS);
  },
});
`;
}

/** `<generated>/access-system.ts` (ACCESS-2a): the step that resolves a requester's grants, as a `@pattern-stack/wiring` system. */
function accessSystemContent(access: CompositionAccessInput, tenants: boolean, banner: string): string {
	return `${banner}
/**
 * The \`access\` system (ACCESS-2a): \`runAs(requester, fn)\` runs work as somebody, with what their roles grant in
 * \`./permissions\` (codegen.config.yaml's \`access:\` block; \`codegen project access\` prints it). The app's own work
 * is \`systemActor(tenantId)\`. Asking for a permission needs no system: \`new Access<Permission>()\`.
 */
import { createGrantResolver, type GrantResolver } from '${access.coreImport}';
import { DEFAULT_ROLE, ROLE_GRANTS } from './permissions';
import { defineSystem } from './wiring';

export const accessSystem = defineSystem({
  name: 'access',
  uses: [],
  create: (): GrantResolver => createGrantResolver({ source: '${access.source}', grants: ROLE_GRANTS, defaultRole: DEFAULT_ROLE, tenants: ${tenants} }),
});
`;
}

/** A hand-written list of commands the commands table joins, exported from it with each command's own types. */
interface HandWrittenCommands {
	/** A line for the table's doc, and one for the list's. */
	doc: string;
	about: string;
	imports: string[];
	/** Its export in `<generated>/commands.ts`, the expression that builds it, and what it runs on (over `app`). */
	listConst: string;
	list: string;
	apis: string;
	/** The commands of it that name a way in (`expose`), by their place in the list. */
	offeredTo: (way: WayIn) => WayInHandWritten['offered'];
}

/**
 * Identity's share of the commands table (ID-1b): the workspace commands, built for the project (the requester system's
 * workspace source, \`workspace.yaml\`'s limits), on the \`workspaces\` module.
 */
function identityCommands(plan: IdentityPlan, identity: CompositionIdentityInput): HandWrittenCommands {
	return {
		doc: 'With identity, the workspace operations too, on the `workspaces` module; a way in runs them inside `enterRequest(…)`.',
		imports: [
			`import { workspaceCommandsFor } from '${identity.coreImport}';`,
			`import { workspaceSource } from './${REQUESTER_SYSTEM_FILE.replace(/\.ts$/, '')}';`,
		],
		about: "ID-1b: the workspace operations, hand-written (identity's entities have no generated commands). Each keeps its own types.",
		listConst: 'workspaceOperations',
		// The service's type says what `membership list` and `user me` answer, from the generated shapes.
		list: `workspaceCommandsFor<ModuleApis['${WORKSPACES_MODULE}']['service']>({ source: workspaceSource, limits: { name: ${plan.limits.name}, slug: ${plan.limits.slug} } })`,
		apis: `app.module('${WORKSPACES_MODULE}')`,
		offeredTo: (way) =>
			Object.entries(WORKSPACE_EXPOSE).flatMap(([command, expose], index) => {
				const name = (expose as Partial<Record<WayIn, string>>)[way];
				return name === undefined ? [] : [{ index, command, name, effect: WORKSPACE_COMMAND_EFFECTS[command as keyof typeof WORKSPACE_EXPOSE] }];
			}),
	};
}

interface IdentityPlan {
	/** The module holding identity's repositories (the `identity` context's). */
	module: string;
	moduleFile: string;
	/** Absolute: `membership.wiring.ts` (`createMembershipRepository`). */
	membershipWiringFile: string;
	/** Absolute, without its extension: `membership.entity` (the `memberships` table the locked reads select from). */
	membershipEntityFile: string;
	/** Absolute, without its extension: `user.reference` (the shape `user.yaml`'s `shapes.reference` declares). */
	userReferenceFile: string;
	/** `workspace.yaml`'s `max_length`s, which `workspace create` checks. */
	limits: WorkspaceFieldLimits;
}

/**
 * Identity's plan (ID-1), or a refusal: its three entities, in the `identity` context, with `membership.role`'s choices
 * the rights table's; and the author's principal source.
 */
function planIdentity(
	input: CompositionInput,
	definitions: ReadonlyArray<
		{ entity: { name: string; context?: string }; fields?: Record<string, { choices?: unknown; max_length?: unknown }> }
	>,
	moduleOf: Map<string, string>,
	plans: Map<string, ModulePlan>,
	naming: (entity: string) => EntityModuleNaming,
): IdentityPlan {
	const identity = input.identity!;
	for (const name of IDENTITY_ENTITIES) {
		const d = definitions.find((x) => x.entity.name === name);
		if (!d) {
			throw new Error(
				`[codegen] wiring: pattern-stack: identity is installed and there is no '${name}' entity: keep the ${name}.yaml ` +
					'`subsystem install identity` vendored into <entities>/identity/ (or re-run it).',
			);
		}
		if (d.entity.context !== IDENTITY_CONTEXT) {
			throw new Error(
				`[codegen] wiring: pattern-stack: identity's '${name}' entity must be in the '${IDENTITY_CONTEXT}' context ` +
					`(context: ${IDENTITY_CONTEXT} in ${name}.yaml): the workspaces module reads its repositories from that module.`,
			);
		}
	}
	const membership = definitions.find((x) => x.entity.name === 'membership')!;
	const choices = membership.fields?.role?.choices;
	const same =
		Array.isArray(choices) && choices.length === identity.roles.length && identity.roles.every((r) => choices.includes(r));
	if (!same) {
		throw new Error(
			`[codegen] wiring: pattern-stack: membership.yaml's role choices (${Array.isArray(choices) ? choices.join(', ') : 'none'}) ` +
				`must be identity's roles, ${identity.roles.join(', ')}: the workspace operations' rights table is keyed by them.`,
		);
	}
	if (!fs.existsSync(identity.principalSourceFile)) {
		throw new Error(
			`[codegen] wiring: pattern-stack: the requester system reads the principal from ${identity.principalSourceFile}, ` +
				'which is missing: re-run `codegen subsystem install identity` to write it, then bind your sign-in there.',
		);
	}
	// ID-1b: `workspace create` checks the project's own limits, so a value its column can't hold is `invalid-input`.
	const workspace = definitions.find((x) => x.entity.name === 'workspace')!;
	const limitOf = (field: keyof WorkspaceFieldLimits): number => {
		const max = workspace.fields?.[field]?.max_length;
		if (typeof max !== 'number') {
			throw new Error(
				`[codegen] wiring: pattern-stack: workspace.yaml's '${field}' needs a max_length: \`workspace create\` checks it, ` +
					'so a value its column cannot hold is refused as invalid input rather than reaching the database.',
			);
		}
		return max;
	};
	const limits: WorkspaceFieldLimits = { name: limitOf('name'), slug: limitOf('slug') };
	const module = moduleOf.get('membership')!;
	const membershipFiles = naming('membership');
	return {
		module,
		moduleFile: plans.get(module)!.file,
		membershipWiringFile: membershipFiles.wiringFile,
		membershipEntityFile: membershipFiles.entityFile,
		userReferenceFile: naming('user').referenceFile,
		limits,
	};
}

/**
 * \`<generated>/requester-system.ts\` (ID-1): who a request is and in which workspace, as a \`@pattern-stack/wiring\`
 * system. Each port is its registry's row for the \`identity:\` block's value; nothing else picks a backend.
 */
function requesterSystemContent(identity: CompositionIdentityInput, plan: IdentityPlan, file: string, banner: string): string {
	const create = `create${repositoryClassName('membership')}`;
	return `${banner}
/**
 * The \`requester\` system (ID-1): the requester port the HTTP layer calls before every command (\`resolve\`), and
 * \`runAs({ principalId, workspaceId }, fn)\` for work with no request that acts for a person (a job's step, an agent).
 * The principal comes from your \`principalSource\`, the workspace from the \`${identity.workspaceFrom}\` source, the role from the
 * \`${identity.cache}\` requester cache (filled from the memberships, evicted when one changes). Each port is its registry's row for codegen.config.yaml's \`identity:\` block.
 *
 * It builds its own membership repository: a system can't depend on a module, and a repository is stateless over
 * \`db\`, so this one reads what the \`${plan.module}\` module's does.
 */
import {
  REQUESTER_CACHES,
  REQUESTER_RESOLVERS,
  WORKSPACE_SOURCES,
  type RequesterCache,
  type RequesterResolver,
  type WorkspaceSource,
} from '${identity.coreImport}';
import { ${create} } from '${relativeImport(file, plan.membershipWiringFile)}';
import { principalSource } from '${relativeImport(file, identity.principalSourceFile)}';
import { defineSystem } from './wiring';

export interface RequesterApi extends RequesterResolver {
  /** The membership cache; the workspace operations invalidate it in their transactions. */
  cache: RequesterCache;
  /** How a request names its workspace (and the route prefix the HTTP layer mounts under). */
  workspaces: WorkspaceSource;
}

/**
 * How a request names its workspace: the \`${identity.workspaceFrom}\` row, built once. The requester resolves through it, and the
 * commands table routes the workspace commands under its \`routePrefix\`, so the two can't disagree.
 */
export const workspaceSource: WorkspaceSource = WORKSPACE_SOURCES['${identity.workspaceFrom}']();

export const requesterSystem = defineSystem({
  name: 'requester',
  uses: ['access', 'database'],
  create: ({ access, database }): RequesterApi => {
    const memberships = ${create}(database.db);
    const cache = REQUESTER_CACHES['${identity.cache}']({
      db: database.db,
      lookup: async ({ principalId, workspaceId }) =>
        (await memberships.findByWorkspaceIdAndUserId(workspaceId, principalId))?.role ?? null,
    });
    const workspaces = workspaceSource;
    const resolver = REQUESTER_RESOLVERS['${identity.resolver}']({ access, principals: principalSource, workspaces, cache });
    return {
      resolve: (request) => resolver.resolve(request),
      runAs: (who, fn) => resolver.runAs(who, fn),
      cache,
      workspaces,
    };
  },
  start: ({ cache }) => cache.start(),
  stop: ({ cache }) => cache.stop(),
});
`;
}

/** \`<generated>/workspaces-module.ts\` (ID-1): the workspace operations over the identity module's repositories. */
function workspacesModuleContent(
	identity: CompositionIdentityInput,
	plan: IdentityPlan,
	file: string,
	banner: string,
	drizzleTypeImport: string,
): string {
	const moduleType = `${pascalCase(plan.module)}Module`;
	return `${banner}
/**
 * The \`workspaces\` module (ID-1): \`app.module('workspaces').service\` creates a workspace (its creator the owner), adds
 * an existing user, changes a role, removes a member, lists mine, lists who is in one and answers who the caller is. It
 * is the only writer of workspaces and memberships, and each write invalidates the requester cache in its own transaction.
 */
import { and, eq } from 'drizzle-orm';
import { WorkspaceService } from '${identity.coreImport}';
import type { DrizzleClient } from '${drizzleTypeImport}';
import { memberships } from '${relativeImport(file, plan.membershipEntityFile)}';
import { UserReference } from '${relativeImport(file, plan.userReferenceFile)}';
import type { ${moduleType} } from '${relativeImport(file, plan.moduleFile)}';
import type { RequesterApi } from './${REQUESTER_SYSTEM_FILE.replace(/\.ts$/, '')}';
import { defineModule } from './wiring';

export function composeWorkspaces(deps: { database: { db: DrizzleClient }; requester: RequesterApi; ${plan.module}: ${moduleType} }) {
  return {
    service: new WorkspaceService({
      db: deps.database.db,
      workspaces: deps.${plan.module}.repositories.workspace,
      memberships: deps.${plan.module}.repositories.membership,
      users: deps.${plan.module}.repositories.user,
      // One statement, the users read through the reference shape \`user.yaml\` declares: oldest member first, then by id.
      memberRows: (workspaceId) =>
        deps.${plan.module}.repositories.membership.list({
          where: (table) => eq(table.workspaceId, workspaceId),
          columns: { role: true },
          with: { user: UserReference },
          sort: [
            { column: 'createdAt', direction: 'asc' },
            { column: 'id', direction: 'asc' },
          ],
        }),
      ownRow: (userId) => deps.${plan.module}.repositories.user.findById(userId, { columns: { ...UserReference.columns, email: true } }),
      cache: deps.requester.cache,
      workspaceSource: deps.requester.workspaces,
      // The target's membership and the owners, each locked for the write's transaction, so the rights are judged on
      // the rows as they are: a concurrent promote can't slip an owner past a remove, nor two owners leave none.
      membershipForUpdate: async (workspaceId, userId, tx) =>
        (
          await tx
            .select({ id: memberships.id, workspaceId: memberships.workspaceId, userId: memberships.userId, role: memberships.role })
            .from(memberships)
            .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)))
            .for('update')
        )[0] ?? null,
      ownersForUpdate: async (workspaceId, tx) =>
        (
          await tx
            .select({ userId: memberships.userId })
            .from(memberships)
            .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'owner')))
            .for('update')
        ).map((row) => row.userId),
    }),
  };
}

export type WorkspacesModule = ReturnType<typeof composeWorkspaces>;

export const workspacesModule = defineModule({
  name: '${WORKSPACES_MODULE}',
  kind: 'derived',
  dependsOn: ['${plan.module}'],
  uses: ['database', 'requester'],
  create: (deps) => composeWorkspaces(deps),
});
`;
}

interface ConnectionsPlan {
	storeFile: string;
	/** Absolute: `connection.wiring.ts` (`createConnectionRepository`). */
	repositoryWiringFile: string;
}

/**
 * The `connections` system's plan (S-2), or a refusal: it needs the `auth` system (the key), and a generated
 * `connection` entity in the starter's folder whose repository is built from `db` alone.
 */
function planConnections(
	input: CompositionInput,
	connection: { inherits?: unknown; eav?: boolean } | undefined,
	wiringFile: (entity: string) => string,
): ConnectionsPlan {
	const storeFile = input.connections!.storeFile;
	if (!input.auth) {
		throw new Error(
			'[codegen] wiring: pattern-stack: the auth-integrations starter is vendored, and the auth subsystem isn\'t installed: ' +
				'the connection store encrypts with its key. Run `codegen subsystem install auth`.',
		);
	}
	if (!connection) {
		throw new Error(
			`[codegen] wiring: pattern-stack: the auth-integrations starter is vendored (${path.dirname(storeFile)}), and there is ` +
				`no '${CONNECTION_ENTITY}' entity: its store reads and writes it. Keep the starter's connection.yaml and run ` +
				'`codegen entity new --all`.',
		);
	}
	if (connection.inherits !== undefined || connection.eav === true) {
		throw new Error(
			`[codegen] wiring: pattern-stack: the '${CONNECTION_ENTITY}' entity ${connection.inherits !== undefined ? 'inherits a base' : 'is EAV'}, so ` +
				'its repository takes more than `db`, and the `connections` system builds it from `db` alone. Remove ' +
				`\`${connection.inherits !== undefined ? 'inherits:' : 'eav:'}\` from connection.yaml.`,
		);
	}
	const repositoryWiringFile = wiringFile(CONNECTION_ENTITY);
	if (path.dirname(repositoryWiringFile) !== path.dirname(storeFile)) {
		throw new Error(
			`[codegen] wiring: pattern-stack: the '${CONNECTION_ENTITY}' entity generates into ${path.dirname(repositoryWiringFile)}, ` +
				`and the auth-integrations starter (which imports it as ./connection.entity) is in ${path.dirname(storeFile)}: ` +
				'drop `context:` from connection.yaml, or move the starter beside it.',
		);
	}
	return { storeFile, repositoryWiringFile };
}

/**
 * \`<generated>/auth-system.ts\` (S-2): auth's non-HTTP half as a \`@pattern-stack/wiring\` system — the encryption key,
 * the OAuth state store and the callback URL, from the \`auth\` settings.
 */
function authSystemContent(auth: CompositionAuthInput, banner: string): string {
	return `${banner}
/**
 * The \`auth\` system (S-2): what provider connections share, as a \`@pattern-stack/wiring\` system —
 * - \`encryptionKey\`: AES-256-GCM over \`settings.auth.tokenEncryptionKey\` (\`${TOKEN_ENCRYPTION_KEY_ENV}\`); the
 *   connection store encrypts every stored token with it;
 * - \`oauthState\`: the single-use state of a connect → callback dance, in \`auth_oauth_state\`. A route goes through
 *   \`startOAuthConnect\` and \`finishOAuthConnect\` (AUTH-1), so only the browser that started a connect finishes it. It
 *   calls the first inside the requester, where the tenant and the roles are read, and saves the account inside
 *   \`access.runAs(storeAs, …)\`, with the \`storeAs\` that \`finishOAuthConnect\` returns;
 * - \`callbackUrl(provider)\`: where the provider redirects back, \`<settings.auth.redirectUriBase>/auth/<provider>/callback\`.
 * The OAuth routes themselves are \`<generated>/http.ts\`'s (AUTH-2).
 */
import { DrizzleOAuthStateStore, EnvEncryptionKey, oauthCallbackUrl, type IEncryptionKey, type IOAuthStateStore } from '${auth.coreImport}';
import { defineSystem } from './wiring';

export interface AuthApi {
  encryptionKey: IEncryptionKey;
  oauthState: IOAuthStateStore;
  /** The URL a provider redirects back to after an authorize: the authorize request and the code exchange send it. */
  callbackUrl(provider: string): string;
}

export const authSystem = defineSystem({
  name: 'auth',
  uses: ['settings', 'database'],
  create: ({ settings, database }): AuthApi => ({
    encryptionKey: new EnvEncryptionKey({ key: settings.auth.tokenEncryptionKey }),
    oauthState: new DrizzleOAuthStateStore(database.db),
    callbackUrl: (provider) => oauthCallbackUrl(settings.auth.redirectUriBase, provider),
  }),
});
`;
}

/** \`<generated>/connections-system.ts\` (S-2): the connection store, over its own connection repository. */
function connectionsSystemContent(plan: ConnectionsPlan, file: string, banner: string): string {
	const create = `create${repositoryClassName(CONNECTION_ENTITY)}`;
	return `${banner}
/**
 * The \`connections\` system (S-2): the connection store (the auth-integrations starter's \`createConnectionStore\`) as a
 * \`@pattern-stack/wiring\` system — \`reader\` and \`tokenWriter\` (what a refresh strategy takes), \`grantSink\` (what an
 * OAuth callback hands a grant to) and \`connections\` (the facade), every token encrypted with the \`auth\` system's key.
 *
 * A system, not a module, because a provider system's refresh strategy needs it and a system can't depend on a module.
 * So it builds its own connection repository: a repository is stateless over \`db\` and reads the same request state,
 * so it acts as the one in \`connection\`'s module does.
 */
import { createConnectionStore, type ConnectionStore } from '${relativeImport(file, plan.storeFile)}';
import { ${create} } from '${relativeImport(file, plan.repositoryWiringFile)}';
import { defineSystem } from './wiring';

export const connectionsSystem = defineSystem({
  name: 'connections',
  uses: ['database', 'auth'],
  create: ({ database, auth }): ConnectionStore => createConnectionStore(${create}(database.db), auth.encryptionKey),
});
`;
}

/**
 * The \`integrations\` module (S-3): one \`IntegrationRunner\` per (surface, Integrated entity, provider), keyed
 * \`<surface>.<entity>.<provider>\`. Its source is the provider's adapter's \`changeSources[<entity>]\`, its sink the
 * entity's sink over the entity module's repository, its substrate the \`integration\` system's parts; an
 * \`emit_changes\` entity's runs also take its change emitter over the \`events\` system's typed bus. Null when no
 * Integrated entity has a provider (the systems are still composed).
 */
function integrationsModuleFile(
	input: CompositionInput,
	plans: Map<string, ModulePlan>,
	moduleOf: Map<string, string>,
	registryFile: string,
): { file: string; content: string } | null {
	const ig = input.integrations!;
	if (ig.runs.length > 0 && plans.has(INTEGRATIONS_MODULE)) {
		throw new Error(
			`[codegen] wiring: pattern-stack: a context's module is named '${INTEGRATIONS_MODULE}', the module the integration runs ` +
				`are composed in; rename the context`,
		);
	}
	const taken = new Set<string>([...plans.keys(), ...GENERATED_SYSTEM_NAMES]);
	for (const s of ig.systems) {
		if (taken.has(s.name)) {
			throw new Error(
				`[codegen] wiring: pattern-stack: the integration system '${s.name}' would share its name with a module or ` +
					`system of the composition; rename the provider or the context`,
			);
		}
		taken.add(s.name);
	}
	if (ig.runs.length === 0) return null;
	if (!input.integration) {
		throw new Error(
			`[codegen] wiring: pattern-stack: ${[...new Set(ig.runs.map((r) => r.entity))].join(', ')} ` +
				`${ig.runs.length === 1 ? 'is' : 'are'} integrated from a provider, and the integration subsystem isn't installed: ` +
				`run \`codegen subsystem install integration\`.`,
		);
	}
	const emitting = ig.runs.filter((r) => r.emitter);
	if (emitting.length > 0 && !input.events) {
		throw new Error(
			`[codegen] wiring: pattern-stack: ${[...new Set(emitting.map((r) => r.entity))].join(', ')} declare ` +
				`\`integration.sink.emit_changes\`, and the events subsystem isn't installed: run \`codegen subsystem install events\`.`,
		);
	}
	const file = ig.moduleFile;
	const moduleFor = (entity: string): string => {
		const m = moduleOf.get(entity);
		if (!m) throw new Error(`[codegen] wiring: '${entity}' is integrated but has no entity YAML in the set`);
		return m;
	};
	const dependsOn = [...new Set(ig.runs.map((r) => moduleFor(r.entity)))].sort();
	const adapters = [...new Set(ig.runs.map((r) => r.adaptersSystem))].sort();
	const uses = ['integration', ...adapters, ...(emitting.length > 0 ? ['events'] : [])];
	const systemOf = new Map(ig.systems.map((s) => [s.name, s]));
	const byEntity = new Map<string, (typeof ig.runs)[number]>();
	for (const r of ig.runs) byEntity.set(r.entity, r);
	const imports = [
		`import { IntegrationRunner, type IChangeSource } from '${ig.coreImport}';`,
		`import { defineModule } from '${relativeImport(file, registryFile)}';`,
		`import type { IntegrationApi } from '${relativeImport(file, path.join(input.generatedDir, INTEGRATION_SYSTEM_FILE))}';`,
		...(emitting.length > 0 ? [`import type { EventsApi } from '${relativeImport(file, path.join(input.generatedDir, EVENTS_SYSTEM_FILE))}';`] : []),
		...adapters.map((a) => `import type { ${systemOf.get(a)!.apiType} } from '${relativeImport(file, systemOf.get(a)!.file)}';`),
		...dependsOn.map((m) => `import type { ${pascalCase(m)}Module } from '${relativeImport(file, plans.get(m)!.file)}';`),
		...[...byEntity.values()].flatMap((r) => [
			`import type { ${r.projectionType} } from '${relativeImport(file, r.repositoryFile)}';`,
			`import { ${r.sinkClass} } from '${relativeImport(file, r.sinkFile)}';`,
			...(r.emitter ? [`import { ${r.emitter.className} } from '${relativeImport(file, r.emitter.file)}';`] : []),
		]),
	];
	const depsType = [
		'integration: IntegrationApi',
		...adapters.map((a) => `${a}: ${systemOf.get(a)!.apiType}`),
		...dependsOn.map((m) => `${m}: ${pascalCase(m)}Module`),
		...(emitting.length > 0 ? ['events: EventsApi'] : []),
	];
	const surfaces = [...new Set(ig.runs.map((r) => r.surface))].sort();
	const body = surfaces
		.map((surface) => {
			const entities = [...new Set(ig.runs.filter((r) => r.surface === surface).map((r) => r.entity))].sort();
			return `    ${camelCase(surface)}: {\n${entities
				.map((entity) => {
					const runs = ig.runs.filter((r) => r.surface === surface && r.entity === entity);
					return `      ${camelCase(entity)}: {\n${runs
						.map((r) => {
							const T = r.projectionType;
							return (
								`        ${r.adapterKey}: new IntegrationRunner<${T}>({\n` +
								`          ...deps.integration,\n` +
								`          source: deps.${r.adaptersSystem}.adapters.${r.adapterKey}.changeSources.${entity} as IChangeSource<${T}>,\n` +
								`          sink: new ${r.sinkClass}(deps.${moduleFor(entity)}.repositories.${camelCase(entity)}, '${r.provider}'),\n` +
								(r.emitter ? `          emitter: new ${r.emitter.className}(deps.events.typed),\n` : '') +
								`        }),`
							);
						})
						.join('\n')}\n      },`;
				})
				.join('\n')}\n    },`;
		})
		.join('\n');
	const content = `${input.banner}
/**
 * The integrations module (S-3): one \`IntegrationRunner\` per (surface, entity, provider), keyed
 * \`<surface>.<entity>.<provider>\` — \`app.module('integrations').${camelCase(ig.runs[0]!.surface)}.${camelCase(ig.runs[0]!.entity)}.${ig.runs[0]!.adapterKey}.execute(…)\`
 * runs one. Each reads its adapter's change source, writes through the entity's sink over its module's repository, and
 * keeps its cursor and run log on the \`integration\` system. An adapter whose \`changeSources\` has no entry for the
 * entity yet makes that run fail when executed, not at compose.
 */
${imports.join('\n')}

export function composeIntegrations(deps: { ${depsType.join('; ')} }) {
  return {
${body}
  };
}

export type IntegrationsModule = ReturnType<typeof composeIntegrations>;

export const integrationsModule = defineModule({
  name: '${INTEGRATIONS_MODULE}',
  kind: 'derived',
  dependsOn: [${dependsOn.map((m) => `'${m}'`).join(', ')}],
  uses: [${uses.map((u) => `'${u}'`).join(', ')}],
  create: (deps) => composeIntegrations(deps),
});
`;
	return { file, content };
}

/**
 * \`<generated>/integration-system.ts\` (S-3): the integration substrate as a \`@pattern-stack/wiring\` system. Every
 * \`IntegrationRunner\` takes its cursor store, run recorder, differ and multi-tenant flag from here.
 */
/**
 * The integration system's classes by backend (S-3): the cursor store and the run recorder it builds, whether they take
 * the database, and where each comes from (the Nest-free entry, or a backend file by path).
 */
const INTEGRATION_BACKENDS: Readonly<
	Record<
		CompositionIntegrationInput['backend'],
		{ cursorClass: string; recorderClass: string; usesDatabase: boolean; byPath: readonly { name: string; file: string }[] }
	>
> = {
	drizzle: {
		cursorClass: 'PostgresCursorStore',
		recorderClass: 'DrizzleIntegrationRunRecorder',
		usesDatabase: true,
		byPath: [
			{ name: 'PostgresCursorStore', file: 'subsystems/integration/integration-cursor-store.drizzle-backend' },
			{ name: 'DrizzleIntegrationRunRecorder', file: 'subsystems/integration/integration-run-recorder.drizzle-backend' },
		],
	},
	memory: { cursorClass: 'MemoryCursorStore', recorderClass: 'MemoryRunRecorder', usesDatabase: false, byPath: [] },
};

/** `<generated>/integration-system.ts` (S-3), printed from the selected backend's row. */
function integrationSystemContent(integration: CompositionIntegrationInput, banner: string): string {
	const row = INTEGRATION_BACKENDS[integration.backend];
	const byPath = new Set(row.byPath.map((b) => b.name));
	const fromCore = ['DeepEqualDiffer', 'RunsInHand', ...[row.cursorClass, row.recorderClass].filter((c) => !byPath.has(c)), 'type IntegrationSubstrate'];
	const uses = ['access', ...(row.usesDatabase ? [DATABASE_SYSTEM] : [])];
	const args = row.usesDatabase ? `database.db, ${integration.multiTenant}` : `${integration.multiTenant}`;
	return `${banner}
/**
 * The \`integration\` system (S-3): the substrate every integration run shares, as a \`@pattern-stack/wiring\` system —
 * the access step (a run works as \`system\`), the cursor store, the run recorder (the \`integration_runs\` audit log),
 * the runs in hand, the default differ, the multi-tenant flag and the silence a source may keep, from codegen.config.yaml's
 * \`integration:\` block. Its \`stop\` ends the runs in hand: each finishes its record and closes (SYNC-LOCK-1). It stops
 * before \`jobs\`, which would otherwise wait for a step whose run nobody had told to stop. An \`IntegrationRunner\` takes
 * them with its change source and sink:
 * \`new IntegrationRunner({ ...integration, source, sink })\`.
 */
import { ${fromCore.join(', ')} } from '${integration.coreImport}';
${row.byPath.map((b) => `import { ${b.name} } from '${integration.runtimeImport(b.file)}';\n`).join('')}import { defineSystem } from './wiring';

/** The runtime's \`IntegrationSubstrate\`: what \`app.system('integration')\` holds. */
export type IntegrationApi = IntegrationSubstrate;

export const integrationSystem = defineSystem({
  name: 'integration',
  uses: [${uses.map((u) => `'${u}'`).join(', ')}],
  create: ({ ${uses.join(', ')} }): IntegrationApi => ({
    access,
    cursors: new ${row.cursorClass}(${args}),
    recorder: new ${row.recorderClass}(${args}),
    runs: new RunsInHand(),
    differ: new DeepEqualDiffer<object>(),
    multiTenant: ${integration.multiTenant},${integration.silentSourceMinutes === undefined ? '' : `\n    silentSourceMinutes: ${integration.silentSourceMinutes},`}
  }),
  stop: ({ runs }) => runs.stop(),
});
`;
}

/** \`<generated>/events-system.ts\` (S-1): the event bus as a \`@pattern-stack/wiring\` system. */
/**
 * The event bus each \`events.backend\` builds (S-1), one row per backend: its class, what the system uses, and its
 * construction. A backend that drains an outbox (\`bridged\`) takes the bridge's drainer when the bridge is installed
 * (J-1): the drain then starts each trigger's run in the event's own transaction, over the \`jobs\` system's starter.
 */
interface EventBusRow {
	busClass: string;
	bridged: boolean;
	uses(drained: boolean): string[];
	params(drained: boolean): string;
	construct(drained: boolean): string[];
}

/**
 * Whether an events backend's bus drains an outbox, so the bridge can start runs from it (its row's `bridged`): the one
 * answer the bridge's install prerequisite and the events system both read. An unknown backend is refused by its rows.
 */
export function eventBusDrainsOutbox(backend: string): boolean {
	return rowFor('events backend', EVENT_BUSES, backend).bridged;
}

/** The events backends whose bus drains an outbox, for a refusal to name. */
export function outboxEventBackends(): string[] {
	return Object.entries(EVENT_BUSES)
		.filter(([, row]) => row.bridged)
		.map(([name]) => name);
}

const EVENT_BUSES: Readonly<Record<CompositionEventsInput['backend'], EventBusRow>> = {
	drizzle: {
		busClass: 'DrizzleEventBus',
		bridged: true,
		uses: (drained) => ['access', 'database', ...(drained ? ['jobs'] : [])],
		params: (drained) => (drained ? '{ access, database, jobs }' : '{ access, database }'),
		construct: (drained) =>
			drained
				? [
						"    // The bridge (J-1): the drain starts each trigger's run in the event's own transaction, over the jobs starter.",
						'    // Its ledger is the Drizzle delivery repo, the one writer, which checks the tenant. A trigger naming a job this',
						'    // app does not register stops the compose, naming it.',
						'    const deliveries = new DrizzleBridgeDeliveries(database.db, options.multiTenant ?? false);',
						'    const drainer = new BridgeOutboxDrainer(jobs.starter, deliveries, bridgeRegistry);',
						'    drainer.assertTriggersRegistered();',
						'    const bus = new DrizzleEventBus(database.db, access, options, drainer);',
					]
				: ['    const bus = new DrizzleEventBus(database.db, access, options);'],
	},
	memory: {
		busClass: 'MemoryEventBus',
		bridged: false,
		uses: () => ['access'],
		params: () => '{ access }',
		construct: () => ['    const bus = new MemoryEventBus(access, options);'],
	},
};

function eventsSystemContent(
	events: CompositionEventsInput,
	file: string,
	banner: string,
	bridge: CompositionJobsInput['bridge'],
): string {
	const bus = rowFor('events backend', EVENT_BUSES, events.backend);
	const busClass = bus.busClass;
	// J-1: with the bridge installed, a backend that drains an outbox drains each event through the bridge's drainer.
	const drain = bus.bridged && bridge ? bridge : null;
	return `${banner}
/**
 * The \`events\` system (S-1): the event bus the generated services record their writes on, as a \`@pattern-stack/wiring\`
 * system. \`create\` builds the bus, its typed facade and the scheduler (for the events that declare \`schedule:\`);
 * \`start\` runs the drain loop and the scheduler only after every system and module was created, so every subscriber
 * is attached before the first event is delivered. \`stop\` stops both. A handler runs as the role \`system\`, in the
 * tenant its event names.
 */
import { ${busClass} } from '${events.backendImport}';
import { EventScheduler, scheduledEventsFromRegistry, type EventsModuleOptions } from '${events.coreImport}';
import { TypedEventBus, eventRegistry } from '${relativeImport(file, events.generatedEventsDir)}';
${drain ? `import { BridgeOutboxDrainer, DrizzleBridgeDeliveries } from '${drain.coreImport}';\nimport { bridgeRegistry } from '${relativeImport(file, drain.registryFile)}';\n` : ''}import { defineSystem } from './wiring';

/** From codegen.config.yaml's \`events:\` block. */
const options: EventsModuleOptions = {
  backend: '${events.backend}',
  multiTenant: ${events.multiTenant},
  listenNotify: ${events.listenNotify},
};

export interface EventsApi {
  /** The bus the services' lifecycle events go to; \`subscribe(type, handler)\` here. */
  bus: ${busClass};
  /** The typed facade the services publish their \`emits:\` events through. */
  typed: TypedEventBus;
  /** Materializes the scheduled events; null when none declares \`schedule:\`. */
  scheduler: EventScheduler | null;
}

export const eventsSystem = defineSystem({
  name: 'events',
  uses: [${bus.uses(drain !== null).map((u) => `'${u}'`).join(', ')}],
  create: (${bus.params(drain !== null)}): EventsApi => {
${bus.construct(drain !== null).join('\n')}
    const schedules = scheduledEventsFromRegistry(eventRegistry);
    return {
      bus,
      typed: new TypedEventBus(bus, options.multiTenant ?? false),
      scheduler: schedules.length > 0 ? new EventScheduler(bus, schedules) : null,
    };
  },
  start: async ({ bus, scheduler }) => {
    await bus.start();
    try {
      await scheduler?.start();
    } catch (err) {
      // A part that fails to start is not stopped by compose: stop the drain loop this start began.
      await bus.stop();
      throw err;
    }
  },
  stop: async ({ bus, scheduler }) => {
    scheduler?.stop();
    await bus.stop();
  },
});
`;
}

/** \`<generated>/jobs-system.ts\` (J-1): the jobs engine as a \`@pattern-stack/wiring\` system. */
/**
 * The jobs system reads its worker flag from the settings system: the `JOBS_WORKER` row the settings declare
 * (`SUBSYSTEM_SETTINGS_BY_WIRING`), rendered as `settings.<group>.<key>`. Jobs with no settings system, or settings
 * without that row, is refused by name (the generated file would not compile).
 */
function workerSettingOf(settings: CompositionInput['settings']): string {
	const row = settings?.settings.find((s) => s.env === JOBS_WORKER_ENV);
	if (!row) {
		throw new Error(
			`[codegen] wiring: pattern-stack: the jobs system reads its worker flag (${JOBS_WORKER_ENV}) from the settings system, ` +
				`but ${settings ? 'the settings declare no such row' : 'this composition has no settings system'}`,
		);
	}
	return `settings.${row.group}.${row.key}`;
}

/** A jobs setting the jobs system reads, by its env var, as `settings.<group>.<key>`; refused by name when absent. */
function jobsSettingOf(settings: CompositionInput['settings'], env: string): string {
	const row = settings?.settings.find((s) => s.env === env);
	if (!row) throw new Error(`[codegen] wiring: pattern-stack: the jobs system reads ${env} from the settings system, which declares no such row`);
	return `settings.${row.group}.${row.key}`;
}

function jobsSystemContent(jobs: CompositionJobsInput, settings: CompositionInput['settings'], banner: string): string {
	const worker = workerSettingOf(settings);
	// J-3 §1.7: each model provider is a limiter rated by its setting, and the spend ceiling caps every run, read from the
	// settings system.
	const agents = jobsAgentWiring(jobs.modelProviders ?? [], (row) => jobsSettingOf(settings, row.env));
	const limiters = agents.limiters;
	const ceiling = agents.maxUsdPerRun ? `\n      maxUsdPerRun: ${agents.maxUsdPerRun},` : '';
	const engineImport = ['createJobsEngine', 'type JobsEngine', ...(agents.modelLimiters ? ['modelLimiters'] : [])].join(', ');
	return `${banner}
/**
 * The \`jobs\` system (J-1): \`@pattern-stack/jobs\` on the app's Postgres, run in process. \`create\` builds the engine
 * over every job the app defines (\`./jobs\`) and the pools and knobs from codegen.config.yaml's \`jobs:\` block
 * (\`./app-config\`); \`starter.start(key, input, { tenantId })\` starts a run, and the bridge starts one per trigger. A job's code runs
 * as the role \`system\`, in the run's tenant. \`start\` checks every job factory got its dependencies, then runs the
 * executor's loop when this process is a worker
 * (\`JOBS_WORKER\`, default true; \`codegen project settings\` lists it). \`stop\` stops the loop, in-flight work settling.
 */
import { ${engineImport} } from '${jobs.coreImport}';
import { jobLimiters, jobsInProcessOptions } from './app-config';
import { jobDefinitions } from './jobs';
import { defineSystem } from './wiring';

export type JobsApi = JobsEngine;

export const jobsSystem = defineSystem({
  name: 'jobs',
  uses: ['access', 'database', 'settings'],
  create: ({ access, database, settings }): JobsApi =>
    createJobsEngine({
      access,
      db: database.db,
      definitions: jobDefinitions,
      worker: ${worker} === 'true',
      limiters: ${limiters},
      inProcess: jobsInProcessOptions,${ceiling}
    }),
  start: (jobs) => jobs.start(),
  stop: (jobs) => jobs.stop(),
});
`;
}

/**
 * \`<generated>/job-deps.ts\` (J-1): the \`jobDeps\` module, which hands each job factory the composition parts its
 * dependencies name (\`injected<T>('<part>')\`), typed by the factory. Null when no factory names one. A dependency that
 * names no part, or a part this composition doesn't have, is refused, naming the job and the dependency.
 */
function jobDepsModuleFile(
	input: CompositionInput,
	parts: { modules: readonly string[]; systems: readonly string[]; registryFile: string },
): { file: string; content: string } | null {
	const jobs = input.jobs!;
	const modules = new Set(parts.modules);
	const systems = new Set(parts.systems);
	for (const [name, what] of [
		['jobs', 'the jobs system'],
		[JOB_DEPS_MODULE, "the module that provides the job factories' dependencies"],
	] as const) {
		if (modules.has(name)) {
			throw new Error(`[codegen] wiring: pattern-stack: a context's module is named '${name}', which is ${what}; rename the context`);
		}
	}
	const factories = jobs.factories.filter((f) => f.deps.length > 0);
	for (const f of factories) {
		for (const d of f.deps) {
			const where = `job factory '${f.exportName}' (${path.relative(input.generatedDir, f.file)}): its dependency '${d.name}'`;
			if (d.unreadable !== undefined) {
				throw new Error(
					`[codegen] wiring: pattern-stack: ${where} is ${d.unreadable}, which codegen cannot read: write each one ` +
						`\`<name>: injected<T>('<module or system>')\` in the factory's \`deps\` object`,
				);
			}
			if (d.part === undefined) {
				throw new Error(
					`[codegen] wiring: pattern-stack: ${where} must name a composition part, \`injected<T>('<module or system>')\` ` +
						`(there is no container to resolve a class by): ${[...modules, ...systems].join(', ')}`,
				);
			}
			if (!modules.has(d.part) && !systems.has(d.part)) {
				throw new Error(
					`[codegen] wiring: pattern-stack: ${where} names '${d.part}', which this composition has no module or system ` +
						`of: ${[...modules, ...systems].join(', ')}`,
				);
			}
		}
	}
	if (factories.length === 0) return null;
	const named = [...new Set(factories.flatMap((f) => f.deps.map((d) => d.part!)))].sort();
	const dependsOn = named.filter((p) => modules.has(p));
	// SYNC-LOCK-1: this module stops the jobs engine before any system stops, so it asks the integration runs to end first.
	// Without that the engine would wait for a step whose run nobody had told to stop.
	const syncs = input.integration !== null && input.integration !== undefined;
	const uses = [...new Set(['jobs', ...(syncs ? ['integration'] : []), ...named.filter((p) => systems.has(p))])];
	const file = path.join(input.generatedDir, JOB_DEPS_FILE);
	const byFile = new Map<string, string[]>();
	for (const f of factories) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f.exportName]);
	const content = `${input.banner}
/**
 * The \`jobDeps\` module (J-1): hands each job factory the composition parts its dependencies name, typed by the
 * factory, so a wrong part does not compile. Composed last, it is stopped first, and its \`stop\` stops the jobs
 * engine, so no step keeps running against a module that has already stopped.${syncs ? ' Before that it asks the integration\n * runs in hand to end before their next record (SYNC-LOCK-1), so that the engine doesn\'t wait for a step that syncs.' : ''}
 */
import { defineModule } from '${relativeImport(file, parts.registryFile)}';
${syncs ? `import type { IntegrationApi } from './${INTEGRATION_SYSTEM_FILE.replace(/\.ts$/, '')}';\n` : ''}import type { JobsApi } from './${JOBS_SYSTEM_FILE.replace(/\.ts$/, '')}';
${[...byFile.entries()].map(([from, names]) => `import { ${names.join(', ')} } from '${relativeImport(file, from)}';`).join('\n')}

export interface JobDepsModule {
  /** The jobs engine, which this module's \`stop\` stops. */
  readonly jobs: JobsApi;${syncs ? "\n  /** The integration runs in hand, which its \`stop\` asks to end first. */\n  readonly runs: IntegrationApi['runs'];" : ''}
}

export const jobDepsModule = defineModule({
  name: '${JOB_DEPS_MODULE}',
  kind: 'derived',
  dependsOn: [${dependsOn.map((m) => `'${m}'`).join(', ')}],
  uses: [${uses.map((u) => `'${u}'`).join(', ')}],
  create: (deps): JobDepsModule => {
${factories.map((f) => `    deps.jobs.provide(${f.exportName}, { ${f.deps.map((d) => `${d.name}: deps.${d.part}`).join(', ')} });`).join('\n')}
    return { jobs: deps.jobs${syncs ? ', runs: deps.integration.runs' : ''} };
  },
  stop: ${syncs ? '({ jobs, runs }) => {\n    runs.ask();\n    return jobs.stop();\n  }' : '({ jobs }) => jobs.stop()'},
});
`;
	return { file, content };
}

/**
 * A module's construction lines in build order: each after the module's own classes it takes. The order they come in
 * (every repository, then the junction services, then the entity services) is kept wherever nothing forces
 * otherwise, so only an EAV entity's repository, which takes FieldValueService, moves (after that service).
 * A use case's needs count as its service's: `create<Entity>Services` builds both.
 */
function buildOrder(lines: { node: string; line: string }[], graph: ReturnType<typeof deriveProjectClassGraph>['graph']): string[] {
	const nodeOf = new Map(graph.nodes.map((n) => [n.id, n]));
	const serviceOfOwner = new Map(graph.nodes.filter((n) => n.role === 'service').map((n) => [n.owner, n.id]));
	const builder = (id: string): string => {
		const n = nodeOf.get(id);
		return n?.role === 'use_case' ? (serviceOfOwner.get(n.owner) ?? id) : id;
	};
	const inModule = new Set(lines.map((l) => l.node));
	const needs = new Map(lines.map((l) => [l.node, new Set<string>()]));
	for (const e of graph.edges) {
		const from = builder(e.from);
		if (inModule.has(from) && inModule.has(e.to) && from !== e.to) needs.get(from)!.add(e.to);
	}
	const out: string[] = [];
	const done = new Set<string>();
	while (out.length < lines.length) {
		const next = lines.find((l) => !done.has(l.node) && [...needs.get(l.node)!].every((n) => done.has(n)));
		if (!next) throw new Error(`[codegen] wiring: a cycle among ${lines.filter((l) => !done.has(l.node)).map((l) => l.node).join(', ')}`);
		done.add(next.node);
		out.push(next.line);
	}
	return out;
}

/**
 * The entities and junctions whose `.wiring.ts` is missing, or doesn't export what the composition imports from it (a
 * file an older codegen wrote, a list of commands from before the entity's YAML changed, or a junction `junction new` hasn't
 * generated yet). `entity new <one>` re-renders only that entity's, so the composition would not compile; the CLI
 * names them and says to run `entity new --all`.
 */
export function wiringFilesBehind(input: Pick<CompositionInput, 'relations' | 'modulesDir'>): string[] {
	const behind: string[] = [];
	const commandsOf = new Map(
		projectEntityApiInputs(input.relations).map((i) => [i.definition.entity.name, deriveEntityApiSurface(i).commands.map((c) => c.name).join()]),
	);
	for (const d of input.relations.definitions.values()) {
		const e = d.entity.name;
		const naming = entityModuleNaming(d.entity, input.modulesDir);
		const file = naming.wiringFile;
		const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
		const { module, openApi } = wiringImports(e);
		const exports = [...module, ...openApi].map((name) => name.replace(/^type /, ''));
		const commandsText = fs.existsSync(naming.commandsFile) ? fs.readFileSync(naming.commandsFile, 'utf8') : '';
		const hasCommands = !commandsDisabledBy(d);
		if (
			!exports.every((name) => new RegExp(`export (function|type) ${name}\\b`).test(text)) ||
			// H-1: the commands table imports each entity's commands (ID-1: an entity with them off has none).
			(hasCommands && !new RegExp(`export const ${commandsConstName(e)}\\b`).test(commandsText)) ||
			// TRPC-1: and a way in takes each by its place, so a list written before the YAML changed is behind too.
			(hasCommands && [...commandsText.matchAll(/^    name: '([^']+)',$/gm)].map((m) => m[1]).join() !== commandsOf.get(e))
		) {
			behind.push(e);
		}
	}
	// PW-3c: each junction's, which `junction new` writes.
	for (const j of input.relations.junctions.filter((x) => x.between.length === 2)) {
		const { name } = junctionIdentity(j);
		const file = junctionWiringFile(name, input.modulesDir);
		const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
		if (!junctionWiringImports(name).every((n) => new RegExp(`export function ${n}\\b`).test(text))) behind.push(name);
	}
	return behind.sort();
}

/** Plan and write the composition. Returns the files written (or that would be, on a dry run). */
export function emitComposition(input: CompositionInput): CompositionFile[] {
	const files = planComposition(input);
	if (!input.dryRun) {
		for (const f of files) {
			fs.mkdirSync(path.dirname(f.path), { recursive: true });
			generating(f.path, () => writeRecorded(f.path, f.content));
		}
	}
	return files;
}
