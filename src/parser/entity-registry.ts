/**
 * Cross-Entity Naming Registry (ADR-038, FE-1)
 *
 * Loads every entity YAML under a directory and exposes an authoritative
 * name → naming-record map so FK target names (file, plural, class, collection
 * var) are resolved against the TARGET entity's own YAML rather than re-derived
 * by pluralizing strings at emit time. Mirrors the pts generator's
 * `_resolve_relationship_targets`: no plural is ever inferred — `plural` is read
 * straight from `entity.plural`.
 *
 * Tolerant of invalid files: malformed YAMLs are reported as `AnalysisIssue`s
 * (same shape as `loadEntities`) rather than thrown, so one bad file does not
 * sink the whole set.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { emittedStem } from '../config/file-naming.js';
import { sqlTableName } from '../config/table-naming.js';
import { listEntityYamls } from '../utils/find-yaml-files';
import { loadEntityFromYaml, type LoadError } from '../utils/yaml-loader';
import type { AnalysisIssue } from '../analyzer/types';
import type { SyncDeclaration } from '../schema/sync';

export interface EntityRegistryEntry {
	name: string; // 'deal_state'
	plural: string; // authoritative, from YAML entity.plural — the Drizzle export + `db.query` key
	/** The resolved SQL table name (`src/config/table-naming.ts`, TABLE-0). Never an identifier in emitted TS. */
	table: string;
	className: string; // 'DealState'  (pascal of name)
	classNamePlural: string;
	camelName: string; // 'dealState'
	pluralCamelName: string;
	/**
	 * The emitted file stem (NAME-2): kebab-case, `deal-state`. Every generator
	 * that writes a per-entity file names it from this, never from `name` —
	 * `name` is the YAML/DB spelling and the class-name source.
	 */
	fileStem: string; // 'deal-state'
	pluralFileStem: string; // 'deal-states'
	/** `entity.sync` as declared; `null` when it is not. `resolveSync` (`src/derived/sync/`) says what either means. */
	sync: SyncDeclaration | null;
}

export interface LoadEntityRegistryResult {
	registry: Map<string, EntityRegistryEntry>; // keyed by entity name
	issues: AnalysisIssue[]; // invalid YAMLs reported, not thrown
}

// snake_case → camelCase / PascalCase, consistent with prompt.js helpers.
const camelCase = (s: string): string =>
	s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const pascalCase = (s: string): string => {
	const camel = camelCase(s);
	return camel.charAt(0).toUpperCase() + camel.slice(1);
};

/**
 * Convert a load error to analysis issues (mirrors `loadEntities`'
 * `loadErrorToIssue`).
 */
function loadErrorToIssue(error: LoadError): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [
		{
			severity: 'error',
			type: 'parse_error',
			message: error.error,
			path: error.filePath,
		},
	];

	if (error.details) {
		for (const detail of error.details) {
			issues.push({
				severity: 'error',
				type: 'schema_error',
				message: detail,
				path: error.filePath,
			});
		}
	}

	return issues;
}

/**
 * Load the cross-entity naming registry from a directory of entity YAMLs.
 *
 * @param entitiesDir Directory to walk recursively for `*.yaml`/`*.yml`.
 * @returns A name-keyed registry plus any issues encountered (missing dir,
 *   malformed files). Never throws.
 */
export function loadEntityRegistry(
	entitiesDir: string,
	opts: {
		/** The project's resolved `tables.prefix`; every entry's `table` is the SQL name. */
		tablePrefix: string;
		/** Other definition kinds under the entities root (`ProjectLayout.nonEntityDirs`). */
		nonEntityDirs: readonly string[];
	},
): LoadEntityRegistryResult {
	const registry = new Map<string, EntityRegistryEntry>();
	const issues: AnalysisIssue[] = [];

	const resolvedDir = resolve(entitiesDir);

	let files: string[];
	try {
		// A missing root is a read failure here, not the empty set `listEntityYamls` returns.
		if (!existsSync(resolvedDir)) throw new Error('missing');
		files = listEntityYamls(resolvedDir, opts.nonEntityDirs);
	} catch {
		issues.push({
			severity: 'error',
			type: 'parse_error',
			message: `Failed to read directory: ${resolvedDir}`,
			path: resolvedDir,
		});
		return { registry, issues };
	}

	for (const filePath of files) {
		const result = loadEntityFromYaml(filePath);

		if (!result.success) {
			issues.push(...loadErrorToIssue(result));
			continue;
		}

		const { entity } = result.definition;
		registry.set(entity.name, {
			name: entity.name,
			plural: entity.plural, // authoritative — never derived
			table: sqlTableName(entity, opts.tablePrefix),
			className: pascalCase(entity.name),
			classNamePlural: pascalCase(entity.plural),
			camelName: camelCase(entity.name),
			pluralCamelName: camelCase(entity.plural),
			fileStem: emittedStem(entity.name),
			pluralFileStem: emittedStem(entity.plural),
			sync: entity.sync ?? null,
		});
	}

	return { registry, issues };
}
