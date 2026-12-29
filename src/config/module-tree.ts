/**
 * The backend module tree — the ONE rule for where an entity's module
 * lives: `<modules_dir>[/<context>]/<plural>`, each segment kebab-cased by
 * `file-naming.ts` (PATH-1, #645; GEN-0, #649; NAME-2, #695).
 *
 * Read by the hygen emission (`templates/_shared/entity-naming.mjs` re-exports
 * it), the barrels (`src/cli/shared/barrel-generator.ts` › `entityFilePaths`)
 * and the integration assemblies (`src/cli/shared/assembly-emission-generator.ts`
 * › `resolveEntityModuleImports`), so the three agree by construction
 * (charter I1).
 *
 * Ships in the package's `files` (the templates import it, `.ts` resolved by
 * bun), so it may import only node built-ins, runtime dependencies and other
 * shipped modules.
 */

import pluralize from 'pluralize';
import { emittedDir, emittedStem } from './file-naming.js';

/** The fields of an `entity:` block the tree reads. */
export interface ModuleTreeEntity {
	name: string;
	/** The declared plural; `pluralize(name)` for raw YAML that bypassed the schema (which requires it). */
	plural?: string;
	/** Bounded context: nests the module one level under `modules_dir` (#403). */
	context?: string | null;
}

export interface EntityModuleNaming {
	/**
	 * The Drizzle table export (and `db.query` / relations-manifest key) — it
	 * stays snake_case (NAME-2). The module folder is `emittedDir(plural)` and is
	 * kebab-case; the two are deliberately not the same string. A user-chosen
	 * layout may move the folder; it must not touch this. The `pgTable('…')`
	 * argument is NOT this: it is the SQL table name, `sqlTableName`
	 * (`./table-naming.ts`, TABLE-0), which equals `plural` only by default.
	 */
	plural: string;
	/** `<modules_dir>[/<context>]/<plural>`, kebab-cased — the folder holding the entity's files. */
	moduleDir: string;
	/** The entity (+ Drizzle table) module, without extension. */
	entityFile: string;
	/**
	 * The entity's `pgEnum` declarations, without extension: a leaf module that
	 * imports nothing but `drizzle-orm/pg-core`, so another entity file can import an
	 * enum from it at module top level without joining an import cycle (a base and
	 * its children, or a `match:` and its target, import each other).
	 */
	enumsFile: string;
	/**
	 * The entity's reference read option and schema, without extension (SHAPES-1): a leaf that imports only the
	 * entity's own output DTO, so every referrer imports it without joining an import cycle.
	 */
	referenceFile: string;
	/** The entity's shapes (`<Entity>Shapes`), without extension (SHAPES-1). */
	shapesFile: string;
	/** `<moduleDir>/<plural>.module.ts`. */
	moduleFile: string;
	/** `<moduleDir>/<name>.repository.ts`. */
	repositoryFile: string;
	/** `<moduleDir>/<name>.wiring.ts`: the entity's pattern-stack factories (PW-3). */
	wiringFile: string;
	/** `<moduleDir>/<name>.commands.ts`: its commands (H-1a). */
	commandsFile: string;
	/** `<moduleDir>/<name>.custom-fields`, without extension: the value tables of `custom_fields:` (FIELDS-1). */
	customFieldsFile: string;
	/** `<moduleDir>/<name>.field-values`, without extension: what reads and writes those tables (FIELDS-2). */
	fieldValuesFile: string;
}

/**
 * An entity's module naming, from its OWN `entity:` block. `modulesDir` is the
 * module tree's root — the resolved `paths.modules_dir` (project-relative or
 * absolute; the result follows it).
 */
export function entityModuleNaming(entity: ModuleTreeEntity, modulesDir: string): EntityModuleNaming {
	const plural = entity.plural || pluralize.plural(entity.name);
	const dir = emittedDir(plural);
	const moduleDir = entity.context ? `${modulesDir}/${emittedDir(entity.context)}/${dir}` : `${modulesDir}/${dir}`;
	return {
		plural,
		moduleDir,
		entityFile: `${moduleDir}/${emittedStem(entity.name)}.entity`,
		enumsFile: `${moduleDir}/${emittedStem(entity.name)}.enums`,
		referenceFile: `${moduleDir}/${emittedStem(entity.name)}.reference`,
		shapesFile: `${moduleDir}/${emittedStem(entity.name)}.shapes`,
		moduleFile: `${moduleDir}/${emittedStem(plural)}.module.ts`,
		repositoryFile: `${moduleDir}/${emittedStem(entity.name)}.repository.ts`,
		wiringFile: `${moduleDir}/${emittedStem(entity.name)}.wiring.ts`,
		commandsFile: `${moduleDir}/${emittedStem(entity.name)}.commands.ts`,
		customFieldsFile: `${moduleDir}/${emittedStem(entity.name)}.custom-fields`,
		fieldValuesFile: `${moduleDir}/${emittedStem(entity.name)}.field-values`,
	};
}

/**
 * An entity's routes file under an HTTP layer (H-1b): `<moduleDir>/<name><suffix>` (`.routes.ts`), beside its
 * commands. The one rule hygen writes it by and `<generated>/http.ts` imports it by.
 */
export function entityRoutesFile(moduleDir: string, entityName: string, routesFileSuffix: string): string {
	return `${moduleDir}/${emittedStem(entityName)}${routesFileSuffix}`;
}
