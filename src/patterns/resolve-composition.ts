/**
 * Resolve an entity's pattern composition against the registry (ADR-041) — one function, two callers.
 *
 * `compose.ts` decides the spine / capability partition with the lookup injected; this module is that decision
 * bound to the registry, with the library patterns registered. Hygen's `entity-locals.js` calls it for every
 * entity it renders, and `src/derived/api/project.ts` calls it for every entity the CLI derives, so the two
 * cannot disagree about which base class an entity extends or which methods it inherits (ADR-046).
 *
 * Throws on a composition error. Generation time is ADR-041 §4's authoritative gate —
 * `validatePatternComposition()` reports the same errors earlier, but nothing forces a consumer to run it before
 * `entity new`.
 *
 * Hygen-safe: it ships in `package.json` `files`, and imports only modules that do.
 */

import { composePatterns, declaredPatternNames, type PatternDeclaringEntity } from './compose.js';
import { isDomainPattern, type CapabilityPatternDefinition, type PatternDefinition } from './pattern-definition.js';
import { getLibraryPatternNames, getPattern } from './registry.js';
import './library/index.js';

export interface ResolvedPatternComposition {
	patternName: string;
	repositoryBaseClass: string | undefined;
	serviceBaseClass: string | undefined;
	repositoryBaseImport: string | undefined;
	serviceBaseImport: string | undefined;
	/** Comma-separated method lists, as the spine declares them. */
	repositoryInheritedMethods: string[];
	serviceInheritedMethods: string[];
	/**
	 * The reads the service has from the library's own bases, by name: every one the spine, a library pattern it extends
	 * or `Base` lists. Those classes ask for the permission themselves (ACCESS-2c-2). What only an app's pattern lists is its own.
	 */
	libraryServiceReads: string[];
	/** The service extends a class of the app's own, which no library pattern names. */
	appServiceBase: boolean;
	capabilities: CapabilityPatternDefinition[];
}

export function resolvePatternComposition(entity: PatternDeclaringEntity & { name: string }): ResolvedPatternComposition {
	const names = declaredPatternNames(entity);
	const composed = composePatterns(names, getPattern, { entity: entity.name });

	if (composed.errors.length > 0) {
		throw new Error(
			`[codegen] pattern composition failed for '${entity.name}':\n  ` +
				composed.errors.map((e) => e.message).join('\n  '),
		);
	}

	const def = composed.spine;
	if (!def) {
		throw new Error(
			`Pattern '${composed.spineName}' is not registered, and the library 'Base' ` +
				`pattern is also missing. Did the patterns barrel fail to load?`,
		);
	}

	return {
		patternName: def.name,
		repositoryBaseClass: def.repositoryClass,
		serviceBaseClass: def.serviceClass,
		repositoryBaseImport: def.repositoryImport,
		serviceBaseImport: def.serviceImport,
		repositoryInheritedMethods: def.repositoryInheritedMethods ?? [],
		serviceInheritedMethods: def.serviceInheritedMethods ?? [],
		libraryServiceReads: libraryServiceReads(def),
		appServiceBase: !getLibraryPatternNames()
			.map(getPattern)
			.some((p) => p !== undefined && isDomainPattern(p) && p.serviceClass === def.serviceClass && p.serviceImport === def.serviceImport),
		capabilities: composed.capabilities,
	};
}

function libraryServiceReads(spine: PatternDefinition): string[] {
	const library = new Set(getLibraryPatternNames());
	const seen = new Set<string>();
	const reads = new Set<string>();
	const visit = (def: PatternDefinition): void => {
		if (seen.has(def.name)) return;
		seen.add(def.name);
		if (library.has(def.name)) {
			for (const line of def.serviceInheritedMethods ?? []) for (const name of line.split(',')) reads.add(name.trim());
		}
		for (const parent of def.extends ?? []) {
			const up = getPattern(parent);
			if (up && isDomainPattern(up)) visit(up);
		}
	};
	visit(spine);
	// Every generated service extends `BaseService`, whatever its pattern says it extends.
	visit(getPattern('Base') as PatternDefinition);
	return [...reads].filter((name) => name !== '');
}
