/**
 * API-surface parity (ADR-046, PLAN §7.1) — the derived API surface equals what the generator really emits.
 *
 * Per entity, set equality in both directions over the repository's and the service's public methods, the
 * use-case classes and the HTTP routes; every `emitted: false` method must be declared somewhere on its class's
 * base chain (`runtime/base-classes/`, plus the capability mixins).
 *
 * - **Subject A — the checked-in baseline.** Derived from `test/fixtures/entities` under the baseline's own
 *   config; compared with `test/baseline/` (which `just test-baseline` holds equal to what the generator emits).
 * - **Subject B — the render matrix** (`_render-matrix.ts`): the shapes the baseline lacks, rendered in-process
 *   through the real templates.
 *
 * A template that emits a method, use case or route the derivation does not list fails here; so does a
 * derivation that lists one no template emits. The comparator is `_parity-compare.ts`, tested on its own.
 */

import { describe, expect, it } from 'bun:test';

import { resolvePatternComposition } from '../../../templates/entity/new/backend/entity-locals.js';
import { searchControllerClassName } from '../../derived/api/names';
import type { EntityBlockInput } from '../../derived/api/entity';
import type { EntityApiSurface } from '../../derived/api/types';
import { compareEntity } from './_parity-compare';
import { baseChains, diskTree, memoryTree, readGeneratedEntity, type GeneratedTree } from './_generated-files';
import { LIBRARY_PATTERN_DEFINITIONS } from '../../patterns/library/index';
import { isCapabilityPattern, type PatternDefinition } from '../../patterns/pattern-definition';
import { BASELINE_ROOT, baselineModulesDir, baselineSet, deriveSet } from './_inputs';
import { RENDER_MATRIX } from './_render-matrix';
import { RENDER_MODULES_DIR, renderEntities } from './_render';

function disagreements(
	surface: EntityApiSurface,
	entity: EntityBlockInput,
	tree: GeneratedTree,
	modulesDir: string,
): string[] {
	const generated = readGeneratedEntity(tree, entity, modulesDir, resolvePatternComposition(entity), {
		controller: surface.http.routes.find((r) => r.handler === 'getAll')?.controller ?? `${surface.className}Controller`,
		searchController: searchControllerClassName(surface.entity),
	});
	return compareEntity(surface, generated);
}

describe('api-surface parity — Subject A: the checked-in baseline', () => {
	const set = baselineSet();
	const surfaces = deriveSet(set);
	const modulesDir = baselineModulesDir();
	const tree = diskTree(BASELINE_ROOT);

	it('derives every baseline fixture entity (guards against an empty sweep)', () => {
		expect([...surfaces.keys()].sort()).toEqual([
			'account',
			'catalog_entry',
			'communication',
			'contact',
			'customer',
			'deal',
			'deal_state',
			'email',
			'email_thread',
			'field_definition',
			'field_option',
			'invoice',
			'meeting',
			'meeting_transcript',
			'member',
			'note',
			'opportunity',
			'opportunity_line_item',
			'order',
			'organization',
			'person',
			'price_change',
			'price_list',
			'price_list_line',
			'price_list_version',
			'tenant',
			'user',
			'warehouse',
		]);
	});

	for (const definition of set.entities) {
		const name = definition.entity.name;
		it(`${name}: the derived surface is what test/baseline declares`, () => {
			const surface = surfaces.get(name);
			expect(surface).toBeDefined();
			expect(disagreements(surface!, definition.entity, tree, modulesDir)).toEqual([]);
		});
	}
});

describe('api-surface parity — Subject B: the render matrix', () => {
	for (const matrixCase of RENDER_MATRIX) {
		const surfaces = deriveSet(matrixCase);
		const tree = memoryTree(renderEntities(matrixCase, matrixCase.subjects));
		for (const name of matrixCase.subjects) {
			it(`${matrixCase.id} · ${name}: the derived surface is what the templates render`, () => {
				const definition = matrixCase.entities.find((d) => d.entity.name === name);
				const surface = surfaces.get(name);
				expect(definition).toBeDefined();
				expect(surface).toBeDefined();
				expect(disagreements(surface!, definition!.entity, tree, RENDER_MODULES_DIR)).toEqual([]);
			});
		}
	}
});

/**
 * A library pattern lists the methods its base classes add. The catalog, `ACCESS.md` and Studio read that list, so it is
 * held to the classes' source: what is only `protected` can't be told apart at run time. A public write on a library
 * service base would be one no `generate: { writes: false }` takes off (LAYER-3b); it has to be listed here to pass, and
 * `writeVocabulary` refuses the three names on every pattern.
 */
describe('a library pattern lists what its base classes really have', () => {
	const spines = LIBRARY_PATTERN_DEFINITIONS.filter((p) => !isCapabilityPattern(p) && p.serviceClass !== undefined) as PatternDefinition[];
	const listed = (lines: readonly string[] | undefined) => (lines ?? []).flatMap((l) => l.split(',').map((m) => m.trim()));

	it('there are five', () => {
		expect(spines.map((p) => p.name).sort()).toEqual(['Activity', 'Base', 'Integrated', 'Knowledge', 'Metadata']);
	});

	for (const pattern of spines) {
		const chains = baseChains(resolvePatternComposition({ name: 'x', pattern: pattern.name }));
		it(`${pattern.name}: the service's public methods are the listed ones, both ways`, () => {
			const has = new Set(chains.service.flatMap((link) => [...link.methods]));
			// `inTransaction` (PART-4) is no operation on the entity: it reads and writes nothing itself.
			has.delete('inTransaction');
			expect([...has].sort()).toEqual(listed(pattern.serviceInheritedMethods).sort());
		});
		it(`${pattern.name}: the repository has every method listed`, () => {
			const has = new Set(chains.repository.flatMap((link) => [...link.methods]));
			expect(listed(pattern.repositoryInheritedMethods).filter((m) => !has.has(m))).toEqual([]);
		});
	}
});
