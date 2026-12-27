/**
 * Consistency Checker
 *
 * Performs various consistency checks on the domain model:
 * - Missing relationship targets
 * - Missing inverse relationships
 * - Missing indexes on filterable fields
 * - Orphan entities (no relationships)
 * - Circular dependencies
 * - Naming conventions
 * - Missing UI metadata
 */

import type { ParsedEntity, DomainGraph, AnalysisIssue } from './types';
import { findOrphanEntities, findCircularDependencies } from './graph-builder';
import { resolveBehaviorFields } from '../behaviors/index';
import { tenantColumnName } from '../schema/tenancy';
import { holdsKey, isVersionOf } from '../schema/relationship-kinds.js';
import { VERSION_COLUMNS } from '../schema/versions.js';

/**
 * Run all consistency checks on the domain graph
 */
export function checkConsistency(
	graph: DomainGraph,
	tenancyColumn: string,
): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const tables = new Set([...graph.entities.values()].map((e) => e.table));

	// Check each entity
	for (const [name, entity] of graph.entities) {
		issues.push(...checkEntityConsistency(entity));
		issues.push(...checkRelationshipConsistency(entity, graph, tenancyColumn));
		issues.push(...checkNamingConventions(entity));
		issues.push(...checkMissingIndexes(entity, tables));
		issues.push(...checkUiMetadata(entity, tenancyColumn));
		if (entity.queries !== undefined) {
			issues.push(...checkQueryFieldReferences(entity));
		}
		if (entity.integration !== undefined) {
			issues.push(...checkIntegrationFieldMappingReferences(entity));
			issues.push(...checkExternalIdTrackingCollision(entity));
		}
	}

	// Check graph-level issues
	issues.push(...checkOrphanEntities(graph));
	issues.push(...checkCircularReferences(graph));
	issues.push(...checkMissingInverses(graph));

	return issues;
}

/**
 * Check entity-level consistency
 */
function checkEntityConsistency(entity: ParsedEntity): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	// Check for missing primary key
	if (!entity.fields.has('id')) {
		issues.push({
			severity: 'info',
			type: 'missing_id',
			entity: entity.name,
			message: 'Entity missing standard "id" field',
			suggestion: 'Add an "id" field with type "uuid"',
		});
	}

	// Check for missing timestamps
	const hasCreatedAt = entity.fields.has('created_at');
	const hasTimestampsBehavior = entity.behaviors.includes('timestamps');

	if (!hasCreatedAt && !hasTimestampsBehavior) {
		issues.push({
			severity: 'info',
			type: 'missing_timestamps',
			entity: entity.name,
			message: 'Entity missing "created_at" field and "timestamps" behavior',
			suggestion: 'Add "timestamps" to behaviors or add created_at/updated_at fields',
		});
	}

	return issues;
}

/**
 * Whether the target's table carries `column` for an inverse `has_many` /
 * `has_one` to point at (#743). The generator emits it from any of three
 * owners, each read here through the value that owner produced, not
 * re-derived:
 *   - a declared field;
 *   - the FK of one of the target's `belongs_to` edges — including the ones a
 *     `cardinality: one` role derives, whose `foreignKey` the parser took from
 *     `roleForeignKey` (so a custom `column:` / `foreign_key:` is honoured);
 *   - the target's tenant column (`tenantColumnName`, #791), which the tenant
 *     block emits when no field or belongs_to adopts it;
 *   - its user column (`user_tracking`'s `user_id`, USER-1), likewise.
 */
function emitsFkColumn(target: ParsedEntity, column: string, tenancyColumn: string): boolean {
	if (target.fields.has(column)) return true;
	for (const r of target.relationships.values()) {
		if (holdsKey(r) && r.foreignKey === column) return true;
	}
	return (
		tenantColumnName(target.tenantScoped, tenancyColumn) === column ||
		resolveBehaviorFields(target.behaviors).some((f) => f.declarable && f.name === column)
	);
}

/**
 * Check relationship consistency
 */
function checkRelationshipConsistency(
	entity: ParsedEntity,
	graph: DomainGraph,
	tenancyColumn: string,
): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	for (const [relName, rel] of entity.relationships) {
		// No "missing FK field" check on a belongs_to: the relationship (or the
		// role deriving it) EMITS its FK column, so a matching field is optional
		// — declaring one is how an author sets `required` / `index` on it
		// (#743).

		// Check for has_many relationships - target should have the FK field
		if (rel.type === 'has_many' || rel.type === 'has_one') {
			const targetEntity = graph.entities.get(rel.target);
			if (targetEntity) {
				if (!emitsFkColumn(targetEntity, rel.foreignKey, tenancyColumn)) {
					issues.push({
						severity: 'warning',
						type: 'missing_target_fk',
						entity: entity.name,
						field: relName,
						message: `Relationship "${relName}" expects foreign key "${rel.foreignKey}" on "${rel.target}" but field doesn't exist`,
						suggestion: `Add field "${rel.foreignKey}" to "${rel.target}" entity`,
					});
				}
			}
		}
	}

	return issues;
}

/**
 * Check naming conventions
 */
function checkNamingConventions(entity: ParsedEntity): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	// Entity name should be lowercase snake_case
	if (entity.name !== entity.name.toLowerCase()) {
		issues.push({
			severity: 'warning',
			type: 'naming_convention',
			entity: entity.name,
			message: 'Entity name should be lowercase',
			suggestion: `Use "${entity.name.toLowerCase()}"`,
		});
	}

	// Check field naming
	for (const [fieldName] of entity.fields) {
		if (fieldName !== fieldName.toLowerCase()) {
			issues.push({
				severity: 'warning',
				type: 'naming_convention',
				entity: entity.name,
				field: fieldName,
				message: 'Field name should be snake_case',
				suggestion: `Use "${toSnakeCase(fieldName)}"`,
			});
		}
	}

	// Check relationship naming
	for (const [relName] of entity.relationships) {
		if (relName !== relName.toLowerCase()) {
			issues.push({
				severity: 'warning',
				type: 'naming_convention',
				entity: entity.name,
				field: relName,
				message: 'Relationship name should be snake_case',
				suggestion: `Use "${toSnakeCase(relName)}"`,
			});
		}
	}

	return issues;
}

/**
 * Check for missing indexes on filterable fields
 */
function checkMissingIndexes(entity: ParsedEntity, tables: ReadonlySet<string>): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	for (const [fieldName, field] of entity.fields) {
		// A reference has its index without being asked (REF-1), unless its field says `index: false`.
		const isKey = [...entity.relationships.values()].some((r) => holdsKey(r) && r.foreignKey === fieldName);
		const isReference = isKey || (field.foreignKey !== undefined && tables.has(field.foreignKey.table));
		// Check if field is marked as filterable but has no index
		if (field.ui.filterable && !field.index && !field.unique && (field.noIndex || !isReference)) {
			issues.push({
				severity: 'warning',
				type: 'missing_index',
				entity: entity.name,
				field: fieldName,
				message: `Field "${fieldName}" is filterable but has no index`,
				suggestion: 'Add "index: true" to improve query performance',
			});
		}
	}

	return issues;
}

/**
 * Check for missing UI metadata
 */
function checkUiMetadata(entity: ParsedEntity, tenancyColumn: string): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	// System fields that don't need UI metadata. The tenant column is whatever
	// the entity's `tenant_scoped` resolves to, not a literal.
	const systemFields = new Set(['id', 'created_at', 'updated_at', 'deleted_at', tenancyColumn]);
	const tenantColumn = tenantColumnName(entity.tenantScoped, tenancyColumn);
	if (tenantColumn !== null) systemFields.add(tenantColumn);

	for (const [fieldName, field] of entity.fields) {
		if (systemFields.has(fieldName)) continue;

		const hasAnyUiMeta =
			field.ui.label !== undefined ||
			field.ui.type !== undefined ||
			field.ui.group !== undefined;

		if (!hasAnyUiMeta) {
			issues.push({
				severity: 'info',
				type: 'missing_ui_metadata',
				entity: entity.name,
				field: fieldName,
				message: `Field "${fieldName}" has no UI metadata`,
				suggestion: 'Add ui_label, ui_type, ui_group for better admin panel display',
			});
		}
	}

	return issues;
}

/**
 * Check for orphan entities
 */
function checkOrphanEntities(graph: DomainGraph): AnalysisIssue[] {
	const orphans = findOrphanEntities(graph);
	return orphans.map((name) => ({
		severity: 'info' as const,
		type: 'orphan_entity',
		entity: name,
		message: `Entity "${name}" has no relationships to other entities`,
		suggestion: 'Consider if this entity should be related to others',
	}));
}

/**
 * Check for circular references
 */
function checkCircularReferences(graph: DomainGraph): AnalysisIssue[] {
	const cycles = findCircularDependencies(graph);
	return cycles.map((cycle) => ({
		severity: 'info' as const,
		type: 'circular_dependency',
		entity: cycle[0],
		message: `Circular reference detected: ${cycle.join(' -> ')}`,
		suggestion: 'Verify this is intentional (e.g., self-referential hierarchy)',
	}));
}

/**
 * Check for missing inverse relationships
 */
function checkMissingInverses(graph: DomainGraph): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	for (const edge of graph.edges) {
		const { from, to, relationship } = edge;
		const targetEntity = graph.entities.get(to);
		if (!targetEntity) continue;

		// Check if target has an inverse relationship back to source
		const hasInverse = Array.from(targetEntity.relationships.values()).some(
			(rel) => rel.target === from
		);

		// belongs_to relationships typically don't need explicit inverses
		// (the has_many on the other side serves as the inverse)
		if (!hasInverse && !holdsKey(relationship)) {
			issues.push({
				severity: 'info',
				type: 'missing_inverse',
				entity: from,
				field: relationship.name,
				message: `Relationship "${relationship.name}" to "${to}" has no inverse defined on target`,
				suggestion: `Add inverse relationship on "${to}" pointing back to "${from}"`,
			});
		}
	}

	return issues;
}

/**
 * Get the set of all valid field names for an entity, including behavior-added fields
 * a version's own columns, and belongs_to foreign key fields (which the template emits as columns even when
 * not explicitly declared under `fields:`).
 */
function getAvailableFieldNames(entity: ParsedEntity): string[] {
	const entityFieldNames = Array.from(entity.fields.keys());
	const behaviorFields = resolveBehaviorFields(entity.behaviors);
	const behaviorFieldNames = behaviorFields.map((f) => f.name);
	const belongsToFkNames: string[] = [];
	for (const rel of entity.relationships.values()) {
		if (holdsKey(rel) && rel.foreignKey) {
			belongsToFkNames.push(rel.foreignKey);
		}
	}
	const versionColumns = [...entity.relationships.values()].some((r) => isVersionOf(r)) ? VERSION_COLUMNS.map((c) => c.name) : [];
	return [...new Set([...entityFieldNames, ...behaviorFieldNames, ...belongsToFkNames, ...versionColumns])];
}

/**
 * Check that query.by and query.select fields reference existing entity fields
 */
function checkQueryFieldReferences(entity: ParsedEntity): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const availableFields = getAvailableFieldNames(entity);
	const availableSet = new Set(availableFields);

	for (const query of entity.queries ?? []) {
		// Skip by-field validation when via is specified — those fields come from the junction table
		if (!query.via) {
			for (const fieldName of query.by) {
				if (!availableSet.has(fieldName)) {
					issues.push({
						severity: 'error',
						type: 'unknown_query_field',
						entity: entity.name,
						field: fieldName,
						message: `Query references unknown field "${fieldName}" in entity "${entity.name}". Available fields: ${availableFields.join(', ')}`,
					});
				}
			}
		}

		for (const fieldName of query.select ?? []) {
			if (!availableSet.has(fieldName)) {
				issues.push({
					severity: 'error',
					type: 'unknown_query_field',
					entity: entity.name,
					field: fieldName,
					message: `Query references unknown field "${fieldName}" in entity "${entity.name}". Available fields: ${availableFields.join(', ')}`,
				});
			}
		}
	}

	return issues;
}

/**
 * Check that integration field_mapping keys and read_only_fields reference existing entity fields
 */
function checkIntegrationFieldMappingReferences(entity: ParsedEntity): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const availableFields = getAvailableFieldNames(entity);
	const availableSet = new Set(availableFields);

	for (const [providerName, provider] of Object.entries(entity.integration?.providers ?? {})) {
		for (const fieldName of Object.keys(provider.fieldMapping ?? {})) {
			if (!availableSet.has(fieldName)) {
				issues.push({
					severity: 'warning',
					type: 'unknown_integration_field_mapping',
					entity: entity.name,
					field: fieldName,
					message: `Integration field mapping references unknown field "${fieldName}" for provider "${providerName}" in entity "${entity.name}"`,
				});
			}
		}

		for (const fieldName of provider.readOnlyFields ?? []) {
			if (!availableSet.has(fieldName)) {
				issues.push({
					severity: 'warning',
					type: 'unknown_integration_field_mapping',
					entity: entity.name,
					field: fieldName,
					message: `Integration field mapping references unknown field "${fieldName}" for provider "${providerName}" in entity "${entity.name}"`,
				});
			}
		}
	}

	return issues;
}

/**
 * Check for potential collision between external_id_tracking behavior and integration field_mapping
 */
function checkExternalIdTrackingCollision(entity: ParsedEntity): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	const hasExternalIdTracking = entity.behaviors.includes('external_id_tracking');
	if (!hasExternalIdTracking) return issues;

	for (const [providerName, provider] of Object.entries(entity.integration?.providers ?? {})) {
		if (provider.fieldMapping && 'external_id' in provider.fieldMapping) {
			issues.push({
				severity: 'warning',
				type: 'external_id_tracking_collision',
				entity: entity.name,
				field: 'external_id',
				message: `Entity "${entity.name}" has external_id_tracking behavior and also maps "external_id" in integration field_mapping for provider "${providerName}". The behavior-added field may collide with the mapped field.`,
			});
		}
	}

	return issues;
}

/**
 * Convert string to snake_case
 */
function toSnakeCase(str: string): string {
	return str
		.replace(/([A-Z])/g, '_$1')
		.toLowerCase()
		.replace(/^_/, '');
}
