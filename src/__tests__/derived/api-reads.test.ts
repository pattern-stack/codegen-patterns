/**
 * LAYER-2 (ADR-049): the service's API reads — `get`, `page`, and `search` where the YAML declares one — are derived
 * once, beside the plain forwarders, and the read use cases call them. `docs/specs/LAYER-2.md`.
 */

import { describe, expect, it } from 'bun:test';

import { deriveEntityApiSurface, type EntityApiInput, type PatternCompositionInput } from '../../derived/api/entity';
import { baselineSet, deriveSet } from './_inputs';

const surfaces = deriveSet(baselineSet());

const svc = (entity: string, method: string) => ({ entity, layer: 'service', method });
const repo = (entity: string, method: string) => ({ entity, layer: 'repository', method });

describe('the service API reads', () => {
	it('every entity has `get` and `page`; the read use cases call them in one line', () => {
		expect(surfaces.size).toBeGreaterThan(0);
		for (const [name, s] of surfaces) {
			const kinds = s.service.methods.map((m) => m.kind);
			expect(kinds.filter((k) => k === 'get')).toHaveLength(1);
			expect(kinds.filter((k) => k === 'page')).toHaveLength(1);
			expect(s.useCases.find((u) => u.kind === 'find_by_id')!.calls).toEqual(svc(name, 'get'));
			expect(s.useCases.find((u) => u.kind === 'list')!.calls).toEqual(svc(name, 'page'));
			// The plain forwarders are still there, untouched (READ-1 §2.3).
			expect(s.service.methods.filter((m) => m.kind === 'read').map((m) => m.name)).toEqual(['findById', 'findByIds', 'list']);
		}
	});

	it('each reads through its own repository; the search pages through `page`', () => {
		let searches = 0;
		for (const [name, s] of surfaces) {
			const page = s.service.methods.find((m) => m.kind === 'page')!;
			expect(page.delegatesTo).toEqual(repo(name, 'list'));
			expect(page.alsoCalls).toContainEqual(repo(name, 'count'));
			const search = s.service.methods.find((m) => m.kind === 'search');
			const searchUseCase = s.useCases.find((u) => u.kind === 'search');
			expect(search === undefined).toBe(searchUseCase === undefined);
			if (search) {
				searches += 1;
				expect(search.delegatesTo).toEqual(svc(name, 'page'));
				expect(search.origin).toEqual(searchUseCase!.origin);
				expect(searchUseCase!.calls).toEqual(svc(name, 'search'));
			}
		}
		// The set does declare searches, so the branch above ran.
		expect(searches).toBeGreaterThan(0);
	});
});

describe('a name an API read owns is refused', () => {
	const base: EntityApiInput = {
		definition: { entity: { name: 'task', plural: 'tasks' } },
		junctions: [],
		composition: {
			patternName: 'Base',
			repositoryBaseClass: 'BaseRepository',
			serviceBaseClass: 'BaseService',
			repositoryInheritedMethods: [],
			serviceInheritedMethods: [],
			capabilities: [],
		},
		inheritanceChildren: [],
		parts: [],
		inheritanceBase: null,
		discriminatorKinds: null,
		entityLookup: () => null,
	};
	const withComposition = (composition: Partial<PatternCompositionInput>): EntityApiInput => ({
		...base,
		composition: { ...base.composition, ...composition },
	});

	it('the control derives', () => {
		expect(deriveEntityApiSurface(base).service.methods.some((m) => m.kind === 'get')).toBe(true);
	});

	it('a capability forwarder named `page`, naming the capability and the read', () => {
		expect(() => deriveEntityApiSurface(withComposition({ capabilities: [{ name: 'paging', forwarderMethods: ['page'] }] }))).toThrow(
			"[codegen] 'task': the 'paging' capability's forwarder is named 'page', which is the service's page read",
		);
	});

	it("a pattern's inherited service method named `get`", () => {
		expect(() => deriveEntityApiSurface(withComposition({ patternName: 'Keyed', serviceInheritedMethods: ['findByKey, get'] }))).toThrow(
			"the 'Keyed' pattern's inherited service method is named 'get', which is the service's get read",
		);
	});

	it('`search` is free when the entity declares no search', () => {
		expect(() =>
			deriveEntityApiSurface(withComposition({ capabilities: [{ name: 'fulltext', forwarderMethods: ['search'] }] })),
		).not.toThrow();
	});
});
