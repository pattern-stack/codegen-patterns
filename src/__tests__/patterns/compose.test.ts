/**
 * Unit tests for `composePatterns` + `detectMethodCollisions` (ADR-041).
 *
 * These pin the two rulings that changed behaviour rather than added it:
 * spine selection is by contribution and not by position (§2), and a method
 * name a capability contributes is checked at generation time rather than left
 * to the consumer's compiler (§4).
 */

import { VERSION_OPERATIONS } from '../../derived/api/versions';
import { describe, test, expect } from 'bun:test';

import {
	apiReadVocabulary,
	versionOperationVocabulary,
	writeVocabulary,
	composePatterns,
	declaredPatternNames,
	detectMethodCollisions,
} from '../../patterns/compose.ts';
import {
	defineCapabilityPattern,
	definePattern,
	type EntityPatternDefinition,
} from '../../patterns/pattern-definition.ts';

// A self-contained registry — these tests never touch the global one, so they
// cannot be perturbed by (or perturb) the library registration side effects.
const BasePattern = definePattern({
	name: 'Base',
	repositoryClass: 'BaseRepository',
	serviceClass: 'BaseService',
});
const IntegratedPattern = definePattern({
	name: 'Integrated',
	extends: ['Base'],
	repositoryClass: 'IntegratedEntityRepository',
	serviceClass: 'IntegratedEntityService',
});
const ActivityPattern = definePattern({
	name: 'Activity',
	extends: ['Base'],
	repositoryClass: 'ActivityEntityRepository',
	serviceClass: 'ActivityEntityService',
});
const ColumnsOnlyPattern = definePattern({
	name: 'ColumnsOnly',
	columns: [{ name: 'rank', type: 'integer' }],
});
const GroupPattern = defineCapabilityPattern({
	name: 'Group',
	kind: 'capability',
	mixin: 'WithGroup',
	mixinImport: '@shared/base-classes/with-group',
	forwarderMethods: [{ name: 'members', action: 'read' }],
});
const IndividualPattern = defineCapabilityPattern({
	name: 'Individual',
	kind: 'capability',
	mixin: 'WithIndividual',
	mixinImport: '@shared/base-classes/with-individual',
	forwarderMethods: [{ name: 'principal', action: 'read' }],
});

const REGISTRY = new Map<string, EntityPatternDefinition>([
	['Base', BasePattern],
	['Integrated', IntegratedPattern],
	['Activity', ActivityPattern],
	['ColumnsOnly', ColumnsOnlyPattern],
	['Group', GroupPattern],
	['Individual', IndividualPattern],
]);
const lookup = (name: string): EntityPatternDefinition | undefined =>
	REGISTRY.get(name);

describe('declaredPatternNames', () => {
	test('reads the single `pattern:` form', () => {
		expect(declaredPatternNames({ pattern: 'Integrated' })).toEqual(['Integrated']);
	});

	test('reads the `patterns:` array form, order preserved', () => {
		expect(declaredPatternNames({ patterns: ['Group', 'Integrated'] })).toEqual([
			'Group',
			'Integrated',
		]);
	});

	test('a pattern-free entity declares nothing', () => {
		expect(declaredPatternNames({})).toEqual([]);
	});
});

describe('composePatterns — spine selection (ADR-041 §2)', () => {
	test('no declared pattern falls back to the library Base spine', () => {
		const composed = composePatterns([], lookup);
		expect(composed.spineName).toBe('Base');
		expect(composed.capabilities).toEqual([]);
		expect(composed.errors).toEqual([]);
	});

	test('one inheritable base is the spine', () => {
		const composed = composePatterns(['Integrated'], lookup);
		expect(composed.spineName).toBe('Integrated');
		expect(composed.spine?.repositoryClass).toBe('IntegratedEntityRepository');
	});

	test('the spine is found regardless of position — the rule is not `patterns[0]`', () => {
		const first = composePatterns(['Group', 'Integrated', 'Individual'], lookup);
		const last = composePatterns(['Individual', 'Group', 'Integrated'], lookup);
		expect(first.spineName).toBe('Integrated');
		expect(last.spineName).toBe('Integrated');
		expect(first.errors).toEqual([]);
		expect(last.errors).toEqual([]);
	});

	test('a pattern contributing only columns is not a spine candidate', () => {
		const composed = composePatterns(['ColumnsOnly'], lookup);
		expect(composed.spineName).toBe('Base');
		expect(composed.errors).toEqual([]);
	});

	test('a declared ancestor of another candidate is redundant, not a competitor', () => {
		const composed = composePatterns(['Base', 'Integrated'], lookup);
		expect(composed.spineName).toBe('Integrated');
		expect(composed.errors).toEqual([]);
	});

	test('two inheritable bases is a hard error naming both', () => {
		const composed = composePatterns(['Integrated', 'Activity'], lookup, {
			entity: 'message',
		});
		expect(composed.errors).toHaveLength(1);
		expect(composed.errors[0]?.code).toBe('pattern_multiple_spines');
		expect(composed.errors[0]?.message).toContain('Integrated, Activity');
		expect(composed.errors[0]?.message).toContain("kind: 'capability'");
		expect(composed.errors[0]?.message).toContain("Entity 'message'");
	});

	test('reordering two spine bases reports the same error', () => {
		const a = composePatterns(['Integrated', 'Activity'], lookup);
		const b = composePatterns(['Activity', 'Integrated'], lookup);
		expect(a.errors).toHaveLength(1);
		expect(b.errors).toHaveLength(1);
	});

	test('unknown names are reported back, not silently dropped', () => {
		const composed = composePatterns(['Nope', 'Integrated'], lookup);
		expect(composed.unknown).toEqual(['Nope']);
		expect(composed.spineName).toBe('Integrated');
	});
});

describe('composePatterns — capability layering', () => {
	test('capabilities keep declaration order (rightmost ends up outermost at emit)', () => {
		const composed = composePatterns(
			['Group', 'Integrated', 'Individual'],
			lookup,
		);
		expect(composed.capabilities.map((c) => c.name)).toEqual([
			'Group',
			'Individual',
		]);
	});

	test('capabilities never become the spine', () => {
		const composed = composePatterns(['Group', 'Individual'], lookup);
		expect(composed.spineName).toBe('Base');
		expect(composed.capabilities).toHaveLength(2);
		expect(composed.errors).toEqual([]);
	});
});

describe('detectMethodCollisions (ADR-041 §4)', () => {
	const cap = (source: string, methods: string[]) => ({
		source,
		methods,
		capability: true,
	});
	const generated = (source: string, methods: string[]) => ({
		source,
		methods,
		capability: false,
	});

	test('two capabilities contributing the same name collide', () => {
		const errors = detectMethodCollisions([
			cap("capability 'A'", ['members']),
			cap("capability 'B'", ['members']),
		]);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.code).toBe('pattern_method_collision');
		expect(errors[0]?.message).toContain("'members'");
	});

	test('a capability colliding with a generated query method is reported', () => {
		const errors = detectMethodCollisions([
			cap("capability 'A'", ['findByEmail']),
			generated('`queries:`', ['findByEmail']),
		]);
		expect(errors).toHaveLength(1);
	});

	test('the pre-existing queries × FK overlap is NOT reported', () => {
		// Both are codegen-generated and the precedence rule that resolves them
		// is documented in repository.ejs.t. Reporting it would break entities
		// that work today.
		const errors = detectMethodCollisions([
			generated('`queries:`', ['findByAccountId']),
			generated('an FK-traversal method', ['findByAccountId']),
		]);
		expect(errors).toEqual([]);
	});

	test('distinct vocabularies produce no error', () => {
		const errors = detectMethodCollisions([
			cap("capability 'A'", ['members']),
			cap("capability 'B'", ['principal']),
			generated('`queries:`', ['findByEmail']),
		]);
		expect(errors).toEqual([]);
	});

	const spineService = (methods: string[]) => ({ ...generated("the spine 'Keyed' (service)", methods), layer: 'service' as const });
	const spineRepository = (methods: string[]) => ({ ...generated("the spine 'Keyed' (repository)", methods), layer: 'repository' as const });

	test("a pattern's service method named like an API read is reported, with no capability involved (LAYER-2)", () => {
		const errors = detectMethodCollisions([spineService(['findByKey', 'get']), apiReadVocabulary(false)]);
		expect(errors.map((e) => e.message)).toEqual([
			"Method 'get' is contributed by the spine 'Keyed' (service) and the generated service's own API reads. Rename the pattern's — the generated class defines that name itself, so the pattern's would never run.",
		]);
	});

	test('a capability forwarder named like an API read is reported', () => {
		const errors = detectMethodCollisions([cap("capability 'Paging'", ['page']), apiReadVocabulary(false)]);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toContain("capability 'Paging'");
	});

	test('`search` is the service\'s only where the entity declares one', () => {
		expect(detectMethodCollisions([spineService(['search']), apiReadVocabulary(false)])).toEqual([]);
		expect(detectMethodCollisions([spineService(['search']), apiReadVocabulary(true)])).toHaveLength(1);
	});

	test("a pattern's service method named like a generated write is reported, with what to do (LAYER-3b)", () => {
		for (const name of ['create', 'update', 'delete', 'upsertByNaturalKey']) {
			expect(detectMethodCollisions([spineService(['findByKey', name]), writeVocabulary()]).map((e) => e.message)).toEqual([
				`Method '${name}' is contributed by the spine 'Keyed' (service) and the generated service's own writes. Take it off the pattern's list — a generated service declares its own writes, only when its entity has them. To wrap one, override \`createRow\`, \`updateRow\` or \`deleteRow\` on the pattern's service base; a keyed upsert of your own takes another name.`,
			]);
		}
		// The library's repositories list all three, and keep them.
		expect(detectMethodCollisions([spineRepository(['create', 'update', 'delete']), writeVocabulary()])).toEqual([]);
	});

	test("on a version, a pattern's service method or a capability's forwarder named like an operation is reported; elsewhere it is free (LAYER-3b)", () => {
		for (const { name } of VERSION_OPERATIONS) {
			for (const by of [spineService([name]), cap("capability 'Publishing'", [name])]) {
				const [error, ...more] = detectMethodCollisions([by, versionOperationVocabulary(true)]);
				expect(more).toEqual([]);
				expect(error?.message).toStartWith(`Method '${name}' is contributed by ${by.source} and the generated service's operations on a version. Rename the pattern's`);
				expect(detectMethodCollisions([by, versionOperationVocabulary(false)])).toEqual([]);
			}
			expect(detectMethodCollisions([spineRepository([name]), versionOperationVocabulary(true)])).toEqual([]);
		}
	});

	test("a pattern's REPOSITORY method of that name is another class's, so it is free", () => {
		expect(detectMethodCollisions([spineRepository(['get', 'search']), apiReadVocabulary(true)])).toEqual([]);
		// Named on both classes, only the service's clashes, so only it is named.
		const [error] = detectMethodCollisions([spineRepository(['get']), spineService(['get']), apiReadVocabulary(true)]);
		expect(error?.message).toContain('(service)');
		expect(error?.message).not.toContain('(repository)');
	});

	test('one name colliding across three vocabularies reports once, naming all', () => {
		const errors = detectMethodCollisions([
			cap("capability 'A'", ['members']),
			cap("capability 'B'", ['members']),
			generated('`queries:`', ['members']),
		]);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toContain("capability 'A'");
		expect(errors[0]?.message).toContain("capability 'B'");
		expect(errors[0]?.message).toContain('`queries:`');
	});
});
