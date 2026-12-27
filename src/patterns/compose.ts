/**
 * Pattern composition — spine selection + capability layering (ADR-041).
 *
 * TypeScript allows exactly one base class. A composed entity therefore emits
 * **one inherited spine** (a domain pattern) plus **N layered capabilities**
 * (`kind: 'capability'`), and this module is where that partition is decided —
 * once, for every caller:
 *
 *   - `validatePatternComposition()` reports the errors as `AnalysisIssue`s at
 *     `analyze` / `entity validate` time;
 *   - the backend locals builder throws them at generation time, which is
 *     the authoritative gate (ADR-041 §4).
 *
 * Nothing here touches the registry — the lookup is injected — so the hygen
 * subprocess and the analyzer share one implementation with no import cycle.
 *
 * See `docs/adrs/ADR-041-capability-composition-emission.md` and
 * `docs/specs/CAP-1.md` §2.
 */

import { API_READ_METHOD, FAMILY_METHOD, WRITE_METHOD } from '../derived/api/names.js';
import { VERSION_OPERATIONS } from '../derived/api/versions.js';
import {
	isCapabilityPattern,
	isDomainPattern,
	type CapabilityPatternDefinition,
	type EntityPatternDefinition,
	type PatternDefinition,
} from './pattern-definition.js';

/** Name of the library pattern used as the spine when nothing else is inheritable. */
export const DEFAULT_SPINE = 'Base';

export type CompositionErrorCode =
	| 'pattern_multiple_spines'
	| 'pattern_method_collision';

export interface CompositionError {
	code: CompositionErrorCode;
	message: string;
}

export interface ComposedPatterns {
	/** The pattern whose repository/service class the entity extends. */
	spineName: string;
	/** Resolved spine record — `undefined` only when even `Base` is unregistered. */
	spine: PatternDefinition | undefined;
	/**
	 * Capabilities in declaration order. Mixin nesting follows this order with
	 * the **rightmost outermost** (ADR-041 §6), i.e. `[A, B]` emits `B(A(Spine))`.
	 */
	capabilities: CapabilityPatternDefinition[];
	/** Declared names the lookup could not resolve. Reported by the caller. */
	unknown: string[];
	errors: CompositionError[];
}

/** Minimal shape of the parsed entity block this module reads. */
export interface PatternDeclaringEntity {
	name?: string;
	pattern?: string;
	patterns?: string[];
}

/**
 * Normalise `pattern:` (single) and `patterns:` (multi) into one list,
 * preserving declaration order. The two are mutually exclusive at the schema
 * level, so at most one shape is set by the time anything calls this.
 */
export function declaredPatternNames(
	entity: PatternDeclaringEntity,
): string[] {
	if (Array.isArray(entity.patterns) && entity.patterns.length > 0) {
		return [...entity.patterns];
	}
	return entity.pattern ? [entity.pattern] : [];
}

/**
 * Partition an entity's declared patterns into one spine + N capabilities.
 *
 * **Spine selection is not positional** (ADR-041 §2). Reordering `patterns:`
 * must never change which class is inherited, so the spine is *the* declared
 * domain pattern that contributes an inheritable base — wherever it sits in the
 * list. A candidate another candidate `extends` is dropped as redundant rather
 * than treated as a competitor, so `patterns: [Base, Integrated]` resolves to
 * `Integrated` (ADR-031's single-depth chain; ADR-041 open follow-up #3).
 *
 * Two surviving candidates is a hard error. Single inheritance means one of
 * them could only be dropped, and dropping one silently is the defect ADR-041
 * exists to fix.
 */
export function composePatterns(
	names: readonly string[],
	lookup: (name: string) => EntityPatternDefinition | undefined,
	opts: { entity?: string } = {},
): ComposedPatterns {
	const errors: CompositionError[] = [];
	const unknown: string[] = [];
	const capabilities: CapabilityPatternDefinition[] = [];
	const domains: PatternDefinition[] = [];

	for (const name of names) {
		const def = lookup(name);
		if (!def) {
			unknown.push(name);
			continue;
		}
		if (isCapabilityPattern(def)) {
			capabilities.push(def);
		} else if (isDomainPattern(def)) {
			domains.push(def);
		}
	}

	const candidates = domains.filter(
		(d) =>
			(typeof d.repositoryClass === 'string' && d.repositoryClass.length > 0) ||
			(typeof d.serviceClass === 'string' && d.serviceClass.length > 0),
	);

	// Drop candidates that another candidate already extends — a declared
	// ancestor is redundant, not a second spine.
	const extended = new Set<string>();
	for (const c of candidates) {
		for (const parent of c.extends ?? []) extended.add(parent);
	}
	const spines = candidates.filter((c) => !extended.has(c.name));

	const where = opts.entity ? `Entity '${opts.entity}'` : 'This entity';

	if (spines.length > 1) {
		errors.push({
			code: 'pattern_multiple_spines',
			message:
				`${where} declares ${spines.length} inheritable spine bases ` +
				`(${spines.map((s) => s.name).join(', ')}). Only one inheritable spine ` +
				`base is allowed; express the other capability as kind: 'capability'.`,
		});
	}

	const spineDef = spines.length === 1 ? spines[0] : undefined;
	const spineName = spineDef ? spineDef.name : DEFAULT_SPINE;
	const resolvedSpine = spineDef ?? asDomain(lookup(DEFAULT_SPINE));

	return { spineName, spine: resolvedSpine, capabilities, unknown, errors };
}

function asDomain(
	def: EntityPatternDefinition | undefined,
): PatternDefinition | undefined {
	if (!def || isCapabilityPattern(def)) return undefined;
	return def;
}

/** One named set of method names participating in the collision check. */
export interface MethodVocabulary {
	/** Human-readable origin, e.g. `capability 'Actor'` or `queries:`. */
	source: string;
	methods: readonly string[];
	/**
	 * Whether this vocabulary comes from a capability. Only collisions that
	 * involve at least one capability, or an `owned` vocabulary, are reported —
	 * see below.
	 */
	capability: boolean;
	/**
	 * The generated class these methods are on. Absent: both, as a capability's
	 * are (its mixin on the repository, the forwarder on the service). Methods on
	 * different classes never clash.
	 */
	layer?: 'repository' | 'service';
	/**
	 * Names the generated class defines itself: nobody else may contribute one to that class, capability or not. The value
	 * is what the author of a clash is told to do.
	 */
	owned?: string;
}

/**
 * The generated service's API reads (LAYER-2) as a vocabulary: `get` and `page`,
 * and `search` where the entity declares one. A pattern method of the same name
 * on the service would never run.
 */
export function apiReadVocabulary(hasSearch: boolean): MethodVocabulary {
	const { get, page, search } = API_READ_METHOD;
	return {
		source: "the generated service's own API reads",
		methods: hasSearch ? [get, page, search] : [get, page],
		capability: false,
		layer: 'service',
		owned: "Rename the pattern's — the generated class defines that name itself, so the pattern's would never run.",
	};
}

/**
 * The generated service's writes (LAYER-3b) as a vocabulary, whether or not the
 * entity has them: a pattern's own `create` would hide behind the generated one,
 * and on an entity with writes off it would bring the write back.
 */
export function writeVocabulary(): MethodVocabulary {
	return {
		source: "the generated service's own writes",
		methods: [...Object.values(WRITE_METHOD), FAMILY_METHOD.upsertByNaturalKey],
		capability: false,
		layer: 'service',
		owned:
			"Take it off the pattern's list — a generated service declares its own writes, only when its entity has them. " +
			"To wrap one, override `createRow`, `updateRow` or `deleteRow` on the pattern's service base; a keyed upsert of " +
			'your own takes another name.',
	};
}

/**
 * The operations on a version as a vocabulary, for an entity that is one
 * (`version_of`), whether or not its writes are on. On any other entity the
 * names are free: an article's own `publish` is the app's.
 */
export function versionOperationVocabulary(isVersion: boolean): MethodVocabulary {
	return {
		source: "the generated service's operations on a version",
		methods: isVersion ? VERSION_OPERATIONS.map((o) => o.name) : [],
		capability: false,
		layer: 'service',
		owned:
			"Rename the pattern's — the generated service of a version declares these itself, unless `generate: { writes: false }` " +
			"takes them off. One of your own goes over the repository's.",
	};
}

/**
 * Pre-detect method-name collisions across the codegen-known vocabularies
 * (ADR-041 §4): a capability's `forwarderMethods`, `queries:` methods, and
 * the FK-traversal finders. A generation-time error here is a better answer than
 * the `TS2393` a consumer would otherwise meet in generated code.
 *
 * Only collisions **involving a capability**, or a name the generated class
 * **owns** (its API reads, its writes, a version's operations), are reported. The `queries:` ×
 * FK-traversal overlap is pre-existing, intentional and already resolved by a
 * documented precedence rule with its own emission logic
 * (`backend/repository.ejs.t`) — it is a resolved overlap, not an
 * undetected clash, and reporting it would break working entities.
 *
 * Callers also pass the FK-traversal `findBy<Fk>` names and the spine's
 * declared `repositoryInheritedMethods` / `serviceInheritedMethods` (#688).
 * Spine-base methods the pattern does not declare stay invisible to codegen
 * (ADR-041 Context #1), so a clash against one still surfaces as a consumer
 * compile error. That remainder is irreducible and ADR-041 §4 leaves it to
 * `tsc` on purpose.
 */
export function detectMethodCollisions(
	vocabs: readonly MethodVocabulary[],
): CompositionError[] {
	const seen = new Map<string, MethodVocabulary[]>();
	for (const vocab of vocabs) {
		for (const method of vocab.methods) {
			const owners = seen.get(method);
			if (owners) {
				if (!owners.includes(vocab)) owners.push(vocab);
			} else {
				seen.set(method, [vocab]);
			}
		}
	}

	const errors: CompositionError[] = [];
	const reported = (o: MethodVocabulary) => o.capability || o.owned !== undefined;
	const sameClass = (a: MethodVocabulary, b: MethodVocabulary) => !a.layer || !b.layer || a.layer === b.layer;
	for (const [method, contributors] of seen) {
		const owners = contributors.filter((o) =>
			contributors.some((other) => other !== o && sameClass(o, other) && (reported(o) || reported(other))),
		);
		if (owners.length < 2) continue;
		const remedy = owners.find((o) => o.owned)?.owned ?? 'Rename one of them — the composed class can only declare it once.';
		errors.push({
			code: 'pattern_method_collision',
			message: `Method '${method}' is contributed by ${owners.map((o) => o.source).join(' and ')}. ${remedy}`,
		});
	}
	return errors.sort((a, b) => a.message.localeCompare(b.message));
}
