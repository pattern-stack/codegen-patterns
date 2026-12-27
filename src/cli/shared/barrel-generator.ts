/**
 * Barrel generator — writes codegen-owned barrel files that aggregate every
 * entity's NestJS module and every table the app has.
 *
 * Context (see ADR-017): Hygen injects into user-authored `app.module.ts` and
 * `schema.ts` were fragile — they corrupted files silently when the anchors
 * weren't where the template expected. We own these instead:
 *
 *   <generated>/modules.ts           — exports a frozen array of every entity module
 *   <generated>/entities-schema.ts   — re-exports every entity's (and junction's) table
 *   <generated>/subsystems-schema.ts — re-exports every installed subsystem's tables
 *   <generated>/schema.ts            — re-exports the two: every table the app has
 *
 * `schema.ts` is what drizzle-kit and the app read (SCHEMA-1, #348). The relations manifest and the semantic model read
 * `entities-schema.ts`: a subsystem's table there would be on `db.query`, with no scope.
 *
 * The user wires these up exactly once:
 *
 *   // app.module.ts
 *   import { GENERATED_MODULES } from './generated/modules';
 *   @Module({ imports: [DatabaseModule, ...GENERATED_MODULES] })
 *
 *   // schema.ts
 *   export * from './generated/schema';
 *
 * Every `entity new` / `entity new --all` invocation fully regenerates all of
 * them from the full entity set. Deterministic, no state tracking, no
 * mutation of user files.
 */

import { pascalCase } from '../../config/file-naming.js';
import { CODEGEN_BANNER, generating, writeGeneratedFile } from '../../utils/generated-file.js';
import { relativeImport } from '../../utils/import-path.js';
import fs from 'node:fs';
import path from 'node:path';

import pluralize from 'pluralize';
import { junctionPlural } from '../../config/junction-naming.js';
import { junctionsDirFor, relationshipsDirFor } from '../../config/junctions-dir.js';

import { findYamlFiles, listEntityYamls } from '../../utils/find-yaml-files';

import type { Context } from './context.js';
import { SYNC_MODULE_FILE } from '../../emitters/sync/routes.js';
import { syncLayerOf } from './sync-layer.js';
import { roleSourceOf } from '../../derived/access/index.js';
import type { RoleSourceName } from '../../../runtime/access/names.js';
import { resolveRuntimeMode, runtimeImport, type RuntimeMode } from './runtime-import.js';
import { entityModuleNaming } from '../../config/module-tree.js';
import { configOrDefaults } from '../../config/project-config.js';
import {
	loadEntityFromYaml,
	loadRelationshipFromYaml,
	loadJunctionFromYaml,
	detectYamlType,
} from '../../utils/yaml-loader.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { isTenantScoped } from '../../schema/tenancy.js';
import type { PathsConfig } from '../../schema/codegen-config.schema.js';
import { deriveJunctionName } from '../../schema/junction-definition.schema.js';
import { invalidDefinitionError, relationshipFileFailure } from '../../utils/definition-invariant.js';
import { ENTITIES_SCHEMA_MODULE, SCHEMA_MODULE, SUBSYSTEMS_SCHEMA_MODULE } from '../../config/schema-modules.js';
import { regenerateSubsystemSchemaBarrel } from './subsystem-schema-generator.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BarrelGeneratorOptions {
	ctx: Context;
	/** Absolute path to the entities directory. */
	entitiesDir: string;
	/** Other definition kinds under the entities root (`ProjectLayout.nonEntityDirs`); skipped by entity discovery. */
	nonEntityDirs: string[];
	/**
	 * Absolute path to the relationships directory. Optional — when present
	 * relationship modules are included in the generated barrels alongside entity
	 * modules. Falls back to <cwd>/relationships when omitted.
	 */
	relationshipsDir?: string;
	/**
	 * Absolute path to the junctions directory. Optional — when present
	 * junction modules are included in the generated barrels alongside entity
	 * and relationship modules. Falls back to <cwd>/junctions when omitted.
	 */
	junctionsDir?: string;
	/** Absolute path to the directory the barrels should be written into. */
	generatedDir: string;
	/** If true, compute content but don't touch the filesystem. */
	dryRun?: boolean;
	/** Write `modules.ts` (the Nest modules barrel). False for a storage-only target (TGT-2b). Default true. */
	modulesBarrel?: boolean;
	/**
	 * Put the junctions' tables in the schema barrel. Defaults to `modulesBarrel`; pattern-stack wiring (PW-3c) writes no
	 * modules barrel but has junctions.
	 */
	junctions?: boolean;
}

export interface BarrelResult {
	modulesBarrel: string;
	/** False when the modules barrel was not written (a storage-only target, TGT-2b): `modulesBarrel` is then unused. */
	modulesBarrelWritten: boolean;
	/** `schema.ts`: every table the app has, the entities' and the subsystems'. */
	schemaBarrel: string;
	/** Every file a run writes: the modules barrel, when the target has one, and the schema files. */
	files: readonly string[];
	/** The three schema files: `schema.ts` and the two it exports. */
	schemaFiles: readonly string[];
	entityCount: number;
	/** Planned file contents — always populated, useful for dry-run reports. */
	modulesContent: string;
	schemaContent: string;
	/** `entities-schema.ts`'s: one line per entity and junction. */
	entitiesSchemaContent: string;
	/** True when the barrels were actually written to disk. */
	written: boolean;
}

export interface EntityInfo {
	name: string;
	plural: string;
	/**
	 * #403: bounded-context segment. When set, the entity's backend
	 * module folder is nested under `modules/<context>/<plural>/` so the barrel
	 * import path must include it. Relationships and junctions never carry a
	 * context, so they stay flat.
	 */
	context?: string;
	/** Whether the YAML says `tenant_scoped:`: `AccessModule` is told whether any entity is. */
	tenantScoped?: boolean;
	/** Whether the YAML says `custom_fields:`: its value tables are in the schema barrel too (FIELDS-1). */
	customFields?: boolean;
}

// ---------------------------------------------------------------------------
// Entity discovery
// ---------------------------------------------------------------------------

function collectEntities(entitiesDir: string, nonEntityDirs: readonly string[]): EntityInfo[] {
	const files = listEntityYamls(entitiesDir, nonEntityDirs);
	const entities: EntityInfo[] = [];
	for (const file of files) {
		const result = loadEntityFromYaml(file);
		if (!result.success) throw invalidDefinitionError(result);
		const def: EntityDefinition = result.definition;
		entities.push({
			name: def.entity.name,
			plural: def.entity.plural,
			// #403: `entity.context:` nests the module folder; undefined → flat.
			context: def.entity.context,
			tenantScoped: isTenantScoped(def.tenant_scoped),
			customFields: def.custom_fields !== undefined,
		});
	}
	// Deterministic: sort by singular name.
	entities.sort((a, b) => a.name.localeCompare(b.name));
	return entities;
}

/**
 * Discover relationship YAML files and return them in the same shape as
 * entities. Relationships produce a junction module that lives alongside
 * regular modules on disk — so for barrel purposes they're peers.
 *
 * The junction's `plural` is its `table` name when declared, otherwise
 * derived via the `pluralize` library (handles irregular English plurals
 * like category→categories). Matches the convention in
 * templates/relationship/new/prompt.js `deriveTableName()`.
 */
function collectRelationships(relationshipsDir: string): EntityInfo[] {
	const files = fs.existsSync(relationshipsDir) ? findYamlFiles(relationshipsDir) : [];
	const junctions: EntityInfo[] = [];
	for (const file of files) {
		const result = loadRelationshipFromYaml(file);
		if (!result.success) {
			// A file that is not a relationship (no `relationship:` key) is not this
			// step's; one that is, or that does not even parse, is a rejection.
			if (relationshipFileFailure(file, false, result)) throw invalidDefinitionError(result);
			continue;
		}
		const rel = result.definition.relationship;
		const name = rel.name;
		const plural = rel.table ?? pluralize(name);
		junctions.push({ name, plural });
	}
	junctions.sort((a, b) => a.name.localeCompare(b.name));
	return junctions;
}

/**
 * Discover junction YAML files and return them in the same shape as entities.
 * Junction modules are peer modules to entity and relationship modules in the
 * barrel — the import-depth fix from commit 01bb917 covers them automatically
 * because all three feed through the same entityFilePaths() codepath.
 */
export function listJunctionYamls(junctionsDir: string): string[] {
	if (!fs.existsSync(junctionsDir)) return [];
	return findYamlFiles(junctionsDir).filter(
		(full) => detectYamlType(full) === 'junction',
	);
}

function collectJunctions(junctionsDir: string): EntityInfo[] {
	// Every YAML under junctions/ is a junction definition (`loadJunctionSet`'s rule).
	const files = fs.existsSync(junctionsDir) ? findYamlFiles(junctionsDir) : [];
	const junctions: EntityInfo[] = [];
	for (const file of files) {
		const result = loadJunctionFromYaml(file);
		if (!result.success) throw invalidDefinitionError(result);
		const def = result.definition;
		const name = deriveJunctionName(def);
		const plural = junctionPlural(name);
		junctions.push({ name, plural });
	}
	junctions.sort((a, b) => a.name.localeCompare(b.name));
	return junctions;
}

// ---------------------------------------------------------------------------
// Path computation
// ---------------------------------------------------------------------------

/** The resolved `paths.*` key the barrel's module paths read. */
export type BarrelPaths = Pick<PathsConfig, 'modules_dir'>;

/**
 * Where each entity's module + schema file lives, relative to project root —
 * the backend module tree, `entityModuleNaming` (src/config/module-tree.ts,
 * GEN-0 #649): <modules_dir>[/<context>]/<plural>/{<plural>.module,<name>.entity}.ts
 */
export function entityFilePaths(
	info: EntityInfo,
	paths: BarrelPaths
): {
	moduleFile: string;
	moduleClass: string;
	schemaFile: string;
	/** The value tables, a file only an entity with `custom_fields:` has. */
	customFieldsFile: string;
} {
	const naming = entityModuleNaming(info, paths.modules_dir);
	return {
		moduleFile: naming.moduleFile,
		moduleClass: `${pascalCase(info.plural)}Module`,
		// The Drizzle table lives in the entity file.
		schemaFile: `${naming.entityFile}.ts`,
		customFieldsFile: `${naming.customFieldsFile}.ts`,
	};
}

// ---------------------------------------------------------------------------
// Content builders
// ---------------------------------------------------------------------------

const HEADER = `${CODEGEN_BANNER}\n\n`;

/**
 * The runtime modules the barrel lists before the entities', in order. In the barrel because it is the one generated
 * file every app imports into its `AppModule`, so regenerating is enough to get them.
 *
 * - `KnownErrorsModule`: the global filter that answers an error the runtime knows with its own status instead of a 500.
 * - `AccessModule`: who every request is from, or nobody (ACCESS-2b-2), and `ACCESS`, the step that resolves a requester's
 *   roles into grants, over `./permissions` (ACCESS-2a), and whether the app has tenants (ACCESS-2b-1).
 */
const RUNTIME_MODULES = [
	{ moduleClass: 'KnownErrorsModule', runtimePath: 'nest-error-filter', entry: () => 'KnownErrorsModule' },
	{
		moduleClass: 'AccessModule',
		runtimePath: 'nest-access.module',
		entry: (roleSource: RoleSourceName, tenants: boolean) =>
			`AccessModule.forRoot({ source: '${roleSource}', grants: ROLE_GRANTS, defaultRole: DEFAULT_ROLE, tenants: ${tenants} })`,
	},
] as const;
/** What `<generated>/sync/sync.module.ts` exports (SYNC-2). */
const SYNC_MODULE = 'SyncModule';

export function buildModulesBarrel(
	entities: EntityInfo[],
	barrelFile: string,
	paths: BarrelPaths,
	runtimeMode: RuntimeMode,
	roleSource: RoleSourceName,
	/** The project serves feeds (SYNC-2): their module, `<generated>/sync/sync.module.ts`, is listed last. */
	feeds = false,
): string {
	const imports: string[] = [
		...RUNTIME_MODULES.map((m) => `import { ${m.moduleClass} } from '${runtimeImport(runtimeMode, m.runtimePath)}';`),
		"import { DEFAULT_ROLE, ROLE_GRANTS } from './permissions';",
	];
	const tenants = entities.some((e) => e.tenantScoped);
	const exportsList: string[] = RUNTIME_MODULES.map((m) => m.entry(roleSource, tenants));

	const taken = new Set<string>([...RUNTIME_MODULES.map((m) => m.moduleClass), ...(feeds ? [SYNC_MODULE] : [])]);
	for (const ent of entities) {
		const { moduleFile, moduleClass } = entityFilePaths(ent, paths);
		if (taken.has(moduleClass)) {
			throw new Error(
				`entity '${ent.name}' (plural: ${ent.plural}) would generate ${moduleClass}, the name of a runtime module ` +
					'<generated>/modules.ts lists: give it another `plural:`',
			);
		}
		const importPath = relativeImport(barrelFile, moduleFile);
		imports.push(`import { ${moduleClass} } from '${importPath}';`);
		exportsList.push(moduleClass);
	}
	if (feeds) {
		imports.push(`import { ${SYNC_MODULE} } from './sync/${SYNC_MODULE_FILE.replace(/\.ts$/, '')}';`);
		exportsList.push(SYNC_MODULE);
	}

	const body =
		imports.join('\n') +
		'\n\n' +
		`export const GENERATED_MODULES = [\n${exportsList
			.map((n) => `\t${n},`)
			.join('\n')}\n] as const;\n`;

	return HEADER + body;
}

/** `schema.ts`'s content: every table the app has, whatever is generated or installed. */
export const SCHEMA_BARREL_CONTENT = `${HEADER}// Every table codegen gives this app: point drizzle-kit's \`schema\` here, and import tables from here.
// A table you wrote yourself isn't in here. List its file beside this one, or your next migration drops it.
export * from './${ENTITIES_SCHEMA_MODULE}';
export * from './${SUBSYSTEMS_SCHEMA_MODULE}';
`;

/** `entities-schema.ts`'s content: one line per entity and junction. */
export function buildEntitiesSchemaBarrel(
	entities: EntityInfo[],
	barrelFile: string,
	paths: BarrelPaths
): string {
	if (entities.length === 0) {
		return `${HEADER}export {};\n`;
	}

	const lines = entities.flatMap((ent) => {
		const { schemaFile, customFieldsFile } = entityFilePaths(ent, paths);
		const files = ent.customFields ? [schemaFile, customFieldsFile] : [schemaFile];
		return files.map((file) => `export * from '${relativeImport(barrelFile, file)}';`);
	});

	return HEADER + lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

export async function regenerateBarrels(
	opts: BarrelGeneratorOptions
): Promise<BarrelResult> {
	const {
		ctx,
		entitiesDir,
		nonEntityDirs,
		relationshipsDir = relationshipsDirFor(ctx.cwd),
		junctionsDir = junctionsDirFor(ctx.cwd),
		generatedDir,
		dryRun = false,
		modulesBarrel = true,
		junctions = modulesBarrel,
	} = opts;
	const cwd = ctx.cwd;
	// The resolved `paths` block (PATH-0): `modules_dir` places the modules.
	const paths = configOrDefaults(ctx.config).paths;

	// Compute barrel paths relative to project root so imports line up.
	const generatedRel = (path.relative(cwd, generatedDir) || path.basename(generatedDir)).split(path.sep).join('/');
	const barrelRel = (module: string) => path.posix.join(generatedRel, `${module}.ts`);
	const modulesRel = barrelRel('modules');
	const entitiesSchemaRel = barrelRel(ENTITIES_SCHEMA_MODULE);

	const modulesAbs = path.resolve(cwd, modulesRel);
	const schemaAbs = path.resolve(cwd, barrelRel(SCHEMA_MODULE));
	const entitiesSchemaAbs = path.resolve(cwd, entitiesSchemaRel);

	// JOBS-0 (#655): the app imports every one of them — a failure names the file.
	//
	// Entities, relationship modules, and junction modules all produce peer
	// modules on disk — merge all three into the same deterministic list so the
	// generated barrel reflects the full module graph. Relationships and junctions
	// are silently skipped if their dirs don't exist (the common case for projects
	// that haven't generated any yet).
	//
	// All three feed through entityFilePaths() so the import-depth fix from
	// commit 01bb917 covers junctions automatically.
	// A storage-only target (TGT-2b) has entity tables only: `junction new` / `relationship new` refuse it, so their
	// modules are not in its barrel. Pattern-stack wiring (PW-3c) has junction tables but no relationship pipeline yet.
	const entities = generating(modulesAbs, () =>
		[
			...collectEntities(entitiesDir, nonEntityDirs),
			...(modulesBarrel ? collectRelationships(relationshipsDir) : []),
			...(junctions ? collectJunctions(junctionsDir) : []),
		].sort((a, b) => a.name.localeCompare(b.name)),
	);
	const modulesContent = generating(modulesAbs, () =>
		buildModulesBarrel(
			entities,
			modulesRel,
			paths,
			resolveRuntimeMode(ctx.config),
			roleSourceOf(ctx.config?.access),
			modulesBarrel && syncLayerOf(ctx, { entitiesDir }) !== null,
		),
	);
	const entitiesSchemaContent = generating(entitiesSchemaAbs, () =>
		buildEntitiesSchemaBarrel(entities, entitiesSchemaRel, paths),
	);
	// `schema.ts` exports it, so no command that writes the one can leave the other behind (#348).
	const { schemaBarrel: subsystemsSchemaAbs } = regenerateSubsystemSchemaBarrel({ ctx, generatedDir, dryRun });

	let written = false;
	if (!dryRun) {
		// A storage-only target (TGT-2b) has no Nest modules to import, so no modules barrel.
		if (modulesBarrel) writeGeneratedFile(modulesAbs, modulesContent);
		writeGeneratedFile(entitiesSchemaAbs, entitiesSchemaContent);
		writeGeneratedFile(schemaAbs, SCHEMA_BARREL_CONTENT);
		written = true;
	}

	return {
		modulesBarrel: modulesAbs,
		modulesBarrelWritten: modulesBarrel && !dryRun,
		schemaBarrel: schemaAbs,
		schemaFiles: [schemaAbs, entitiesSchemaAbs, subsystemsSchemaAbs],
		files: [...(modulesBarrel ? [modulesAbs] : []), schemaAbs, entitiesSchemaAbs, subsystemsSchemaAbs],
		entityCount: entities.length,
		modulesContent,
		schemaContent: SCHEMA_BARREL_CONTENT,
		entitiesSchemaContent,
		written,
	};
}
