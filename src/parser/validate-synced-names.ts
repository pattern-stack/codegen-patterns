/**
 * The names a synced record keeps for itself (SYNC-DIFF-1, `docs/specs/SYNC-DIFF-1.md`). In an entity whose sync write is
 * generated (its spine is `Integrated`), the record and the write have members beside the fields: a field of the same name
 * makes two of one. A parent synced too is named by `<relation>_external_id`, which takes reading the parent's YAML, so
 * the rules run over the whole set.
 *
 * `integration.sink.exclude_fields` doesn't lift a rule: the field stays on the record. The columns a behavior adds
 * (`external_id`, `provider`, the timestamps) are already refused as a field (`schema/doubled-columns.ts`).
 *
 * Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { externalIdKeyOf, parentKeyOf } from '../derived/integration/parent-keys.js';
import { composePatterns, declaredPatternNames } from '../patterns/compose.js';
import { getPattern } from '../patterns/registry.js';
import { camelCase } from '../config/file-naming.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { holdsKey } from '../schema/relationship-kinds.js';
import { resolveTenancy } from '../schema/tenancy.js';

/** A field name the record has a member of its own under, and what the member says. */
const RECORD_NAMES: Readonly<Record<string, string>> = {
	fields: 'the custom-field values',
};

function isSynced(definition: EntityDefinition): boolean {
	const spine = composePatterns(declaredPatternNames(definition.entity), getPattern, { entity: definition.entity.name }).spineName;
	return spine === 'Integrated';
}

/** `accountExternalId` to the relation that writes it, for each parent the record names by its external id. */
function parentKeyNames(definition: EntityDefinition, definitionOf: (name: string) => EntityDefinition | null, tenantColumn: string): Map<string, string> {
	const self = definition.entity.name;
	const tenancy = resolveTenancy(self, definition, tenantColumn);
	const names = new Map<string, string>();
	for (const [relName, rel] of Object.entries(definition.relationships ?? {})) {
		if (!holdsKey(rel) || (tenancy?.adopted && rel.foreign_key === tenancy.column)) continue;
		const target = rel.target ?? relName;
		// A parent that isn't there is another rule's to say.
		const parent = target === self ? definition : definitionOf(target);
		const base = typeof parent?.inherits === 'string' ? parent.inherits : parent?.inherits?.base;
		if (parent === null || (base !== undefined && definitionOf(base) === null)) continue;
		if (parentKeyOf(target, definition, definitionOf).lookup === null) continue;
		names.set(externalIdKeyOf(relName, rel as { role?: string | null; foreign_key?: string }, target, self), relName);
	}
	return names;
}

export function validateSyncedNames(
	entities: ParsedEntity[],
	options: { definitions: readonly EntityDefinition[]; tenancyColumn: string },
): AnalysisIssue[] {
	const byName = new Map(options.definitions.map((d) => [d.entity.name, d]));
	const definitionOf = (name: string): EntityDefinition | null => byName.get(name) ?? null;
	const issues: AnalysisIssue[] = [];

	for (const entity of entities) {
		const definition = byName.get(entity.name);
		if (definition === undefined || !isSynced(definition)) continue;
		const parents = parentKeyNames(definition, definitionOf, options.tenancyColumn);

		for (const field of Object.keys(definition.fields ?? {})) {
			const own = Object.hasOwn(RECORD_NAMES, field) ? RECORD_NAMES[field]! : null;
			const relation = parents.get(camelCase(field));
			let message: string | null = null;
			if (own !== null) {
				message = `'${field}' is ${own} in a synced record. Give this field another name.`;
			} else if (relation !== undefined) {
				message = `'${field}' is how a synced record names its '${relation}'. Give this field another name.`;
			}
			if (message === null) continue;
			issues.push({
				severity: 'error',
				type: 'synced_record_name',
				entity: entity.name,
				field,
				message: `'${entity.name}.fields.${field}': ${message}`,
				path: entity.sourcePath,
			});
		}
	}
	return issues;
}
