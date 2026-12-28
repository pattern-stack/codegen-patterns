/**
 * Relations emitter — config + registry → emit context (ADR-044, REL-1).
 *
 * `loadRelationsEmitContext` is the single place the CLI post-steps call to turn
 * a loaded `codegen.config.yaml` into a ready-to-emit {@link RelationsEmitContext}
 * plus the output directory. Like the frontend loader it reads paths off the
 * in-hand config rather than a cwd-bound singleton.
 *
 * Unlike the frontend loader, a zero-entity project is NOT a skip: the emitted
 * `database.module.ts` imports the manifest unconditionally, so an empty
 * manifest still has to exist.
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { loadEntityRegistry } from '../../parser/entity-registry';
import type { EntityDefinition } from '../../schema/entity-definition.schema';
import { withCustomFieldColumns } from '../../schema/custom-fields';
import { withChildrenChoices } from '../../schema/inheritance';
import type { JunctionDefinition } from '../../schema/junction-definition.schema';
import { findYamlFiles, listEntityYamls } from '../../utils/find-yaml-files';
import { assertNoInvalidDefinitions, invalidDefinitionError } from '../../utils/definition-invariant';
import {
	loadEntityFromYaml,
	loadJunctionFromYaml,
} from '../../utils/yaml-loader';
import { TablesConfigSchema, TenancyConfigSchema } from '../../schema/codegen-config.schema';
import { runtimeImport, type RuntimeMode } from '../../cli/shared/runtime-import';
import { projectLayout } from '../../cli/shared/project-layout';
import { junctionIdentity } from './build-graph';
import { sortEntities, type RelationsEmitContext } from './types';

/**
 * Directory names, not `paths.*` defaults: the caller resolves those from the
 * schema (PATH-0, #642). These are the standalone-emitter fallback for a
 * caller that passes no config at all.
 */
const ENTITIES_DIRNAME = 'entities';
const JUNCTIONS_DIRNAME = 'junctions';
const GENERATED_DIRNAME = 'src/generated';

/** The slice of `codegen.config.yaml` this loader reads. */
export interface RelationsConfigInput {
	paths?: {
		/** CFG-0 (#640) declares this as `paths.entities`. */
		entities?: string;
		generated?: string;
		[key: string]: unknown;
	};
	/** ADR-037 runtime mode — decides the manifest's `hopScope` import specifier. */
	runtime?: unknown;
	/** #791 — the project's default tenant column; the hop predicates filter on it. */
	tenancy?: { column?: string };
	/** TABLE-0 — the project's SQL table prefix; the registry resolves each entity's table name. */
	tables?: { prefix?: string };
	[key: string]: unknown;
}

export interface LoadRelationsEmitContextResult {
	ctx: RelationsEmitContext;
	/** Absolute directory the manifest is written into (`paths.generated`). */
	outDir: string;
}

/** Load every junction YAML under `junctionsDir`, sorted by derived name. */
export function loadJunctionDefinitions(junctionsDir: string): JunctionDefinition[] {
	if (!existsSync(junctionsDir) || !statSync(junctionsDir).isDirectory()) return [];
	const defs: JunctionDefinition[] = [];
	// Every YAML under junctions/ is a junction definition (`loadJunctionSet`'s rule).
	for (const file of findYamlFiles(junctionsDir)) {
		const result = loadJunctionFromYaml(file);
		if (!result.success) throw invalidDefinitionError(result);
		defs.push(result.definition);
	}
	return defs.sort((a, b) =>
		junctionIdentity(a).name.localeCompare(junctionIdentity(b).name),
	);
}

/** Load every entity YAML under `entitiesDir` as a raw definition, keyed by name. */
export function loadEntityDefinitions(
	entitiesDir: string,
	nonEntityDirs: readonly string[],
): Map<string, EntityDefinition> {
	const defs = new Map<string, EntityDefinition>();
	if (!existsSync(entitiesDir) || !statSync(entitiesDir).isDirectory()) return defs;
	for (const file of listEntityYamls(entitiesDir, nonEntityDirs)) {
		const result = loadEntityFromYaml(file);
		if (!result.success) throw invalidDefinitionError(result);
		defs.set(result.definition.entity.name, result.definition);
	}
	const all = [...defs.values()];
	for (const def of all) defs.set(def.entity.name, withCustomFieldColumns(withChildrenChoices(def, all), all));
	return defs;
}

/**
 * Build the relations emit context from a project root + loaded config.
 *
 * @param cwd     Project root (the CLI's `--cwd`, NOT `process.cwd()`).
 * @param config  The loaded `codegen.config.yaml`.
 */
export function loadRelationsEmitContext(
	cwd: string,
	config: RelationsConfigInput | null | undefined,
	opts: { entitiesDir?: string; junctionsDir?: string } = {},
): LoadRelationsEmitContextResult {
	const entitiesDir =
		opts.entitiesDir ?? path.resolve(cwd, config?.paths?.entities ?? ENTITIES_DIRNAME);
	const junctionsDir = opts.junctionsDir ?? path.resolve(cwd, JUNCTIONS_DIRNAME);
	const outDir = path.resolve(cwd, config?.paths?.generated ?? GENERATED_DIRNAME);

	const { nonEntityDirs, modules } = projectLayout(cwd, config);
	const tablePrefix = TablesConfigSchema.parse(config?.tables ?? {}).prefix;
	const { registry, issues } = loadEntityRegistry(entitiesDir, { tablePrefix, nonEntityDirs });
	assertNoInvalidDefinitions(issues);
	const mode: RuntimeMode = config?.runtime === 'vendored' ? 'vendored' : 'package';

	return {
		ctx: {
			entities: sortEntities([...registry.values()]),
			definitions: loadEntityDefinitions(entitiesDir, nonEntityDirs),
			junctions: loadJunctionDefinitions(junctionsDir),
			scopeFiltersImport: runtimeImport(mode, 'base-classes/scope-filters'),
			versionsImport: runtimeImport(mode, 'base-classes/versions'),
			outputImport: runtimeImport(mode, 'http/output'),
			modulesImport: path.relative(outDir, modules).split(path.sep).join('/'),
			tenancyColumn: TenancyConfigSchema.parse(config?.tenancy ?? {}).column,
			tablePrefix,
		},
		outDir,
	};
}
