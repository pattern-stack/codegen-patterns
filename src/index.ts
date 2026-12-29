/**
 * Entity Codegen & Domain Analyzer
 *
 * A validation and analysis tool for entity YAML definitions.
 * Parses entities, builds a relationship graph, and detects issues.
 */

import { loadEntities, resolveReferences } from './parser';
import { validateSemanticModel } from './parser/validate-semantic.js';
import { listEntityYamls } from './utils/find-yaml-files.js';
import { loadEntitiesFromYaml } from './utils/yaml-loader.js';
import { validateCustomFields } from './parser/validate-custom-fields.js';
import { validateInheritance } from './parser/validate-inheritance.js';
import { validateIndexNames } from './parser/validate-index-names.js';
import { validateLinks } from './parser/validate-links.js';
import { validateUniques } from './parser/validate-uniques.js';
import { validateParts } from './parser/validate-parts.js';
import { validateSharedDeletes } from './parser/validate-shared-deletes.js';
import { validateSyncDeletes } from './parser/validate-sync-deletes.js';
import { validateSyncedNames } from './parser/validate-synced-names.js';
import { validatePeople } from './parser/validate-people.js';
import { validateReferences } from './parser/validate-references.js';
import { validateTenancy } from './parser/validate-tenancy.js';
import { validateVersions } from './parser/validate-versions.js';
import { buildDomainGraph, checkConsistency, computeStatistics } from './analyzer';
import { validatePatternComposition } from './patterns/validate-composition.js';
import { validateOrchestrationProject } from './patterns/validate-orchestration.js';
import { validateRolesProject } from './roles/validate-roles.js';
import { loadJunctionSummaries } from './parser/load-junctions.js';
import {
	getAllOrchestrationPatterns,
	getAllPatternNames,
} from './patterns/registry.js';
import type { AnalysisIssue, AnalysisResult, OutputFormat } from './analyzer/types';
import { projectSyncMode } from './derived/sync/mode.js';
import { TablesConfigSchema, TenancyConfigSchema } from './schema/codegen-config.schema.js';
import type { SyncMode } from './schema/sync.js';
import { entityTableOwners, sqlTableCollisionMessage, sqlTableCollisions } from './config/table-naming.js';
import { DEFAULT_TARGET_PAIR, targetPairRow } from './targets/pairs.js';

/**
 * Options for `analyzeDomain`. All fields are optional and additive — omitting
 * them keeps the analyzer's behavior identical to pre-PATTERN-4 callers.
 */
export interface AnalyzeDomainOptions {
	/** Other definition kinds under the entities root (`projectLayout(...).nonEntityDirs`) — required (#915). */
	nonEntityDirs: readonly string[];
	/**
	 * CAP-2: the project's `junctions/` directory. When given, a
	 * `cardinality: many` role's `via:` must name a junction that exists there
	 * and joins the right two entities. Without it, `via:` is still checked
	 * against the junction naming rule.
	 */
	junctionsDir?: string;
	/** The project's `tenancy.column` (#791). Absent resolves through `TenancyConfigSchema`, the one owner of the default. */
	tenancyColumn?: string;
	/** What an entity with no `sync:` resolves to in this project (RFC-0006 R8). Absent resolves as a project with no config file does (`projectSyncMode`, `src/derived/sync/`). */
	syncMode?: SyncMode;
	/** The project's `tables.prefix` (TABLE-0). Absent resolves through `TablesConfigSchema`, the one owner of the default. */
	tablePrefix?: string;
	/** The project's `target:`. Absent is the default pair. */
	target?: { database: string; orm: string };
}

/**
 * Analyze a domain from its entity YAML files.
 */
export async function analyzeDomain(
	entitiesDir: string,
	opts: AnalyzeDomainOptions,
): Promise<AnalysisResult> {
	// Load and parse all entity files
	const { entities, issues: loadIssues } = loadEntities(entitiesDir, {
		tablePrefix: TablesConfigSchema.parse({ prefix: opts.tablePrefix }).prefix,
		nonEntityDirs: opts.nonEntityDirs,
	});

	// Resolve cross-entity references
	const resolveIssues = resolveReferences(entities);

	// Build relationship graph
	const graph = buildDomainGraph(entities);

	// Check consistency
	const consistencyIssues = checkConsistency(graph, TenancyConfigSchema.parse({ column: opts.tenancyColumn }).column);

	// PATTERN-4 — pattern composition check. Runs AFTER resolveReferences()
	// (per ADR-031 §3) so entity fields + behaviors are known; the
	// per-entity validator detects column conflicts, unknown patterns, and
	// config-schema failures.
	const patternIssues = entities.flatMap((e) => validatePatternComposition(e));

	// ADR-032 Phase 3-1 — orchestration pattern project-level validator.
	// Compares orchestration names against the domain name set (cross-kind
	// collision is a hard error), and walks each orchestration pattern's
	// registry shape for malformed entries, duplicate keys, and co-keyed
	// keyType drift.
	const orchestrationProjectIssues = validateOrchestrationProject({
		orchestrationPatterns: getAllOrchestrationPatterns(),
		domainPatternNames: getAllPatternNames(),
	});

	// SEM-1 — semantic model cross-check. Runs over the whole set because the
	// measure catalog is one flat namespace: metric legs may name measures on
	// another entity, and both names must be unique across entities.
	const semanticIssues = validateSemanticModel(entities);
	// RFC-0006 (#875) — joined-table inheritance. Reads two YAML files per rule (a
	// child against its base, a `match:` against its target), so it runs over the
	// whole set, over `ParsedEntity`, which carries these keys.
	// `entity validate` and `project inspect --kind analyze` both come through here.
	// #791, #868 — each entity's tenant column, as generation resolves it. TEN-2 — the tenant's own entity: which it is, and who
	// names it without saying whose their rows are.
	const project = {
		tenancyColumn: TenancyConfigSchema.parse({ column: opts.tenancyColumn }).column,
		tablePrefix: TablesConfigSchema.parse({ prefix: opts.tablePrefix }).prefix,
	};
	const definitions = loadEntitiesFromYaml(listEntityYamls(entitiesDir, opts.nonEntityDirs)).successes;
	const { tenant, tenancy, issues: tenancyIssues } = validateTenancy(definitions, project);
	const inheritanceIssues = validateInheritance(entities, {
		tenancyColumn: TenancyConfigSchema.parse({ column: opts.tenancyColumn }).column,
		syncMode: opts.syncMode ?? projectSyncMode(null),
	});
	// ADR-048 / PART-1 — a part against its owner (P1–P8), over the whole set like inheritance.
	const partIssues = validateParts(entities, { ...tenancy, definitions: definitions.map((s) => s.definition) });
	// SYNC-DIFF-1 — a field of a synced entity named like a member of the record.
	const syncedNameIssues = validateSyncedNames(entities, {
		definitions: definitions.map((s) => s.definition),
		tenancyColumn: project.tenancyColumn,
	});
	// KEY-1 — whether each reference can be held to its row's tenant, and what stands beside it relied on. While nobody can tell
	// which entity is the tenant, its advice could contradict that question.
	const referenceIssues = tenant.kind === 'refused' ? [] : validateReferences(entities, tenancy);
	// KEY-1 — a row no one tenant owns, whose delete takes the rows of every tenant.
	const sharedDeleteIssues =
		tenant.kind === 'refused' ? [] : validateSharedDeletes({ ...tenancy, ...project, definitions: definitions.map((s) => s.definition) });
	// EAV-1 — a custom-field value table left open, against the owners and the definitions it holds values of. Raw
	// definitions: `ParsedEntity` carries none of the keys.
	const customFieldIssues = validateCustomFields(definitions, project);
	// DDL-1 — index names are the database's, not a table's, so two entities can't share one.
	const indexNameIssues = validateIndexNames(entities, {
		tenancyColumn: TenancyConfigSchema.parse({ column: opts.tenancyColumn }).column,
		target: targetPairRow(opts.target ?? DEFAULT_TARGET_PAIR),
	});
	// CAP-2 — role targets must be Actors; many-roles must name a junction
	// between the two entities.
	const junctions = opts.junctionsDir ? loadJunctionSummaries(opts.junctionsDir) : undefined;
	const rolesProjectIssues = validateRolesProject({ entities, junctions });
	// PEOPLE-1 — whether what a person is seen through says who belongs where.
	const peopleIssues =
		tenant.kind === 'refused' ? [] : validatePeople(definitions, { ...tenancy, ...project, links: (junctions ?? []).map((j) => j.name) });
	// SYNC-DELETE-1 — a synced row that a delete at the source really deletes: what can stop it, and whose rows go with it.
	const syncDeleteIssues = validateSyncDeletes(entities, {
		...tenancy,
		...project,
		definitions: definitions.map((s) => s.definition),
		junctions: junctions ?? [],
	});
	// VERSION-1 — a version against its owner and everything under it, over the whole set.
	const versionIssues = validateVersions(entities, {
		junctions: junctions ?? [],
		tenancyColumn: TenancyConfigSchema.parse({ column: opts.tenancyColumn }).column,
	});

	// TABLE-0 — two entities resolving to one SQL table (`entity new`'s
	// pre-flight also checks junctions against them).
	const tableCollisionIssues: AnalysisIssue[] = sqlTableCollisions(
		entities.flatMap(entityTableOwners),
	).map((c) => ({
		severity: 'error',
		type: 'sql_table_collision',
		message: sqlTableCollisionMessage(c),
		path: c.owners[0]!.file ?? undefined,
	}));

	// Compute statistics
	const statistics = computeStatistics(graph);

	// Combine all issues
	const allIssues = [
		...loadIssues,
		...resolveIssues,
		...consistencyIssues,
		...patternIssues,
		...orchestrationProjectIssues,
		...semanticIssues,
		...tenancyIssues,
		...inheritanceIssues,
		...syncDeleteIssues,
		...partIssues,
		...syncedNameIssues,
		...versionIssues,
		...referenceIssues,
		...sharedDeleteIssues,
		...peopleIssues,
		...customFieldIssues,
		...indexNameIssues,
		...rolesProjectIssues,
		...tableCollisionIssues,
	];
	// PART-3 — a link against its two ends, and UNIQUE-1 — whose each unique is. Both read scopes, so only over a set that
	// passed every check above.
	if (!allIssues.some((i) => i.severity === 'error')) {
		allIssues.push(...validateLinks(entities, project), ...validateUniques(entities, project));
	}

	// Determine validity (only errors make it invalid)
	const hasErrors = allIssues.some((i) => i.severity === 'error');

	return {
		isValid: !hasErrors,
		entities,
		graph,
		issues: allIssues,
		statistics,
	};
}

// Re-export types
export * from './analyzer/types';

// Re-export parser utilities
export { loadEntities, loadEntityFromYaml, loadJunctionFromYaml } from './parser';

// Re-export junction definition schema surface
export {
	JunctionDefinitionSchema,
	validateJunctionDefinition,
	safeValidateJunctionDefinition,
	type JunctionDefinition,
} from './schema/junction-definition.schema';

// Re-export analyzer utilities
export {
	buildDomainGraph,
	getRelatedEntities,
	findOrphanEntities,
	findCircularDependencies,
	checkConsistency,
	computeStatistics,
} from './analyzer';

// Re-export formatters
export {
	formatConsole,
	formatJson,
	formatMarkdown,
	formatMermaidGraph,
} from './formatters';


// Re-export patterns surface (definePattern + library patterns + registry).
// Importing this barrel has the side effect of pre-registering the five
// library-shipped patterns (Base / Integrated / Activity / Knowledge / Metadata).
export * from './patterns';

// CAP-2 roles: surface — derivation, validator, and the capability names a
// role's validation keys on.
export * from './roles';

// Re-export the field-metadata vocabulary contract (ADR-040): the EAV
// `field_definitions.data_type` → frontend `FieldType` mapping. The same
// constant is emitted into generated apps' `fields/field-meta.ts`; this export
// serves tooling that consumes `@pattern-stack/codegen` directly.
export {
	EAV_DATA_TYPE_TO_FIELD_TYPE,
	type EavDataType,
} from './emitters/frontend/field-meta';
