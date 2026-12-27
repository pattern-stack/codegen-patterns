/**
 * Pattern Composition Validator
 *
 * Enforces the ADR-031 composition rules against parsed entities:
 *
 *   | Case                                                       | Result                 |
 *   |------------------------------------------------------------|------------------------|
 *   | Column conflict between two patterns                       | error                  |
 *   | Column conflict with entity field                          | error                  |
 *   | Column conflict with a behavior field                      | error                  |
 *   | Two inheritable spine bases on one entity                  | error (ADR-041)        |
 *   | `roles:` without `Communication`, or the reverse           | error (CAP-2)          |
 *   | Method-name conflict between two capabilities              | error (ADR-041)        |
 *   | A pattern's service method named like an API read          | error (LAYER-2)        |
 *   | A pattern's service method named like a generated write    | error (LAYER-3b)       |
 *   | …or, on a version, like one of its operations              | error (LAYER-3b)       |
 *   | Method-name conflict against an opaque base                | (TS compile error)     |
 *   | Same implied behavior across patterns                      | silent dedup           |
 *   | Pattern referenced in YAML but not in the registry         | error                  |
 *   | `config:` key for a pattern the entity is not using        | warning                |
 *   | Pattern config fails its Zod schema                        | error                  |
 *
 * Method-name conflicts against an **opaque** base are still not checked here —
 * a pattern exposes its base as a string class name with no machine-readable
 * method list (ADR-031 Decision 1 / ADR-041 Context #1), so they surface as
 * TypeScript compile errors at the consumer. What ADR-041 *made* checkable is
 * the capability vocabulary: a `kind: 'capability'` pattern declares
 * `forwarderMethods`, so collisions between two capabilities are detected here.
 * Collisions between a capability and the emitted `queries:` / relationship
 * methods need the generated method names, which only the backend locals
 * builder computes — that check lives there (charter I1: one declaration of the
 * naming rules), and generation time is ADR-041 §4's authoritative gate anyway.
 *
 * The shape mirrors `src/behaviors/index.ts:81–124` (`validateBehaviors`):
 * a single pass that returns structured issues for `analyzeDomain()` to
 * aggregate.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { resolveBehaviorFields } from '../behaviors/index.js';
import { ACTOR_CAPABILITY } from '../roles/derive.js';
import { isVersionOf } from '../schema/relationship-kinds.js';
import { validateRolesCommunicationPairing } from '../roles/validate-roles.js';
import {
	apiReadVocabulary,
	versionOperationVocabulary,
	writeVocabulary,
	composePatterns,
	declaredPatternNames,
	detectMethodCollisions,
} from './compose.js';
import { forwarderNames } from './pattern-definition.js';
import { getPattern } from './registry.js';

// ============================================================================
// Per-entity validation
// ============================================================================

/**
 * Validate pattern composition for a single entity. Returns an array of
 * `AnalysisIssue` values suitable for concatenation into `analyzeDomain`'s
 * aggregated issue list.
 *
 * Entities with no `pattern:` or `patterns:` declared return an empty
 * array — pattern-free entities are a valid use case (plain `BaseRepository`
 * fallback) and nothing below applies to them.
 */
export function validatePatternComposition(
	entity: ParsedEntity,
): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	const patternNames = declaredPatternNames(entity);

	// Rule: CAP-2 — `roles:` and the `Communication` capability imply each
	// other. Checked BEFORE the no-pattern early return: `roles:` with no
	// `patterns:` at all is the commonest form of the mistake.
	issues.push(...validateRolesCommunicationPairing(entity, patternNames));

	if (patternNames.length === 0) return issues;

	// Column-source tracker: maps column name → human-readable origin.
	// Populated in priority order (entity fields > behavior fields >
	// pattern contributions) so conflict messages name the *existing*
	// contributor correctly.
	const columnSources = new Map<string, string>();

	for (const [name] of entity.fields) {
		columnSources.set(name, `entity field '${name}'`);
	}

	// Behavior fields participate in conflict detection. Behaviors the
	// entity has NOT already declared but that a pattern implies will be
	// added below (silent dedup); conflicts against those show up when
	// the pattern's columns are checked.
	const behaviorFields = resolveBehaviorFields(entity.behaviors);
	for (const bf of behaviorFields) {
		const existing = columnSources.get(bf.name);
		// An entity may declare a `declarable` column itself (`user_id`): one column, not two.
		if (existing && bf.declarable) continue;
		if (existing) {
			// A behavior field colliding with an entity-declared field
			// was already a codegen problem before patterns existed. We
			// surface it here too so the composition check is the single
			// authoritative pass for "column conflicts on this entity."
			issues.push({
				severity: 'error',
				type: 'pattern_column_conflict',
				entity: entity.name,
				message:
					`Behavior-contributed field '${bf.name}' conflicts with ${existing}.`,
			});
			continue;
		}
		columnSources.set(bf.name, `behavior field '${bf.name}'`);
	}

	// Track implied behaviors across all declared patterns so we can
	// assert silent dedup rather than repeat issues — this also lets us
	// return the deduped list for callers that want to thread it into
	// template-locals later without re-walking.
	const impliedBehaviors = new Set<string>(entity.behaviors);

	for (const patternName of patternNames) {
		const def = getPattern(patternName);

		// Rule: pattern referenced in YAML but not in the registry
		if (!def) {
			issues.push({
				severity: 'error',
				type: 'pattern_unknown',
				entity: entity.name,
				message:
					`Unknown pattern '${patternName}'. ` +
					`Library patterns are pre-registered; app patterns are loaded from ` +
					`globs in codegen.config.yaml 'patterns:' (default '<backend_src>/patterns/*.pattern.ts').`,
			});
			continue;
		}

		// Rule: pattern config must match the pattern's Zod schema
		if (def.configSchema) {
			const rawConfig = entity.patternConfig?.[patternName];
			const result = def.configSchema.safeParse(rawConfig ?? {});
			if (!result.success) {
				const detail = result.error.issues
					.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
					.join(', ');
				issues.push({
					severity: 'error',
					type: 'pattern_config_invalid',
					entity: entity.name,
					message:
						`Pattern '${patternName}' config failed validation: ${detail}`,
				});
			} else if (patternName === ACTOR_CAPABILITY) {
				issues.push(...validateActorMembers(entity, result.data));
			}
		}

		// Rule: column contributions conflict with anything already in the
		// column-sources table. The first column to claim a name wins; the
		// second one reports the conflict naming both contributors.
		for (const col of def.columns ?? []) {
			const existing = columnSources.get(col.name);
			if (existing) {
				issues.push({
					severity: 'error',
					type: 'pattern_column_conflict',
					entity: entity.name,
					message:
						`Pattern '${patternName}' contributes column '${col.name}' ` +
						`which conflicts with ${existing}.`,
				});
				continue;
			}
			columnSources.set(col.name, `pattern '${patternName}'`);
		}

		// Silent dedup on implied behaviors — a pattern declaring a
		// behavior the entity already has (or another pattern already
		// contributed) is a no-op, not an error.
		for (const b of def.impliedBehaviors ?? []) {
			impliedBehaviors.add(b);
		}
	}

	// Rules: ADR-041 composition — one inheritable spine, and no method-name
	// collision between the capability vocabularies. `composePatterns` is the
	// single implementation the generation path also runs.
	const composed = composePatterns(patternNames, getPattern, {
		entity: entity.name,
	});
	for (const err of composed.errors) {
		issues.push({
			severity: 'error',
			type: err.code,
			entity: entity.name,
			message: err.message,
		});
	}
	const capabilityVocabs = composed.capabilities
		.filter((c) => (c.forwarderMethods ?? []).length > 0)
		.map((c) => ({
			source: `capability '${c.name}'`,
			methods: forwarderNames(c),
			capability: true,
		}));
	// The spine's declared inherited methods (#688) — a capability forwarder
	// redeclaring one would override the base with an unrelated signature. The
	// repository and service sides are separate vocabularies so the message
	// names the side that clashes (#688 review nit 1).
	const splitMethods = (lines: string[] | undefined): string[] =>
		(lines ?? []).flatMap((line) =>
			line.split(',').map((m) => m.trim()).filter(Boolean),
		);
	const spineVocab = composed.spine
		? [
				{
					source: `the spine '${composed.spineName}' (repository)`,
					methods: splitMethods(composed.spine.repositoryInheritedMethods),
					capability: false,
					layer: 'repository' as const,
				},
				{
					source: `the spine '${composed.spineName}' (service)`,
					methods: splitMethods(composed.spine.serviceInheritedMethods),
					capability: false,
					layer: 'service' as const,
				},
			]
		: [];
	const apiReads = apiReadVocabulary((entity.searchQueries ?? []).length > 0);
	const operations = versionOperationVocabulary([...entity.relationships.values()].some(isVersionOf));
	for (const err of detectMethodCollisions([...capabilityVocabs, ...spineVocab, apiReads, writeVocabulary(), operations])) {
		issues.push({
			severity: 'error',
			type: err.code,
			entity: entity.name,
			message: err.message,
		});
	}

	// Rule: `config:` key for a pattern not in the declared list → warning.
	if (entity.patternConfig) {
		const declared = new Set(patternNames);
		for (const key of Object.keys(entity.patternConfig)) {
			if (!declared.has(key)) {
				issues.push({
					severity: 'warning',
					type: 'pattern_config_unused',
					entity: entity.name,
					message:
						`Config block has key '${key}' but pattern '${key}' is not ` +
						`declared in 'pattern:' or 'patterns:'. Remove the entry or ` +
						`add the pattern.`,
				});
			}
		}
	}

	return issues;
}

/**
 * ADR-041.1: a group `Actor`'s `members:` names one of the entity's own
 * `has_many` relationships — codegen reads the member table and FK from it.
 * The same rule is enforced at generation (the backend
 * `resolveLibraryCapabilityConfig`); this reports it at validation.
 */
function validateActorMembers(entity: ParsedEntity, config: unknown): AnalysisIssue[] {
	const members =
		config !== null && typeof config === 'object' && 'members' in config
			? config.members
			: undefined;
	if (typeof members !== 'string') return [];
	const rel = entity.relationships.get(members);
	if (rel && rel.type === 'has_many') return [];
	return [
		{
			severity: 'error',
			type: 'actor_members_not_has_many',
			entity: entity.name,
			message:
				`${ACTOR_CAPABILITY} members: '${members}' must name one of the entity's has_many ` +
				`relationships${rel ? ` ('${members}' is a ${rel.type})` : ''}.`,
		},
	];
}
