/**
 * The class graph and the backend locals agree, or generation stops naming both (LAYER-1 review: L1, quality N1,
 * adherence note 4).
 *
 * The graph and the locals are derived from one YAML, so no YAML reaches these refusals: each is driven with a
 * graph that disagrees. Covered:
 *   - `entityClassGraph`: a service method that delegates to another owner as a constructor argument must delegate to
 *     a junction (LAYER-1 left only the junction fan-out there);
 *   - `resolveServiceConstructorParams`: the service's constructor is the graph's edges; an EAV definition owner the
 *     EAV block does not print, a junction no fan-out block names, or a reason it has no row for is refused; a
 *     junction's service is a parameter under pattern-stack wiring and a Nest property otherwise;
 *   - `resolveModuleImport`: an owner the module's local blocks do not name is refused.
 */
import { describe, expect, it } from 'bun:test';
import path from 'node:path';

import { deriveEntityApiSurface } from '../../../derived/api/entity';
import { loadProjectApiContext, projectEntityApiInputs } from '../../../derived/api/project';
import { entityClassGraph } from '../../../derived/wiring/classes';
import type { ClassGraph } from '../../../derived/wiring/types';
import {
	resolveModuleImport,
	resolveServiceConstructorParams,
} from '../../../../templates/entity/new/backend/entity-locals.js';

const ROOT = path.resolve(import.meta.dir, '../../../..');

function inputsOf(entities: string, junctions: string) {
	const relations = loadProjectApiContext(ROOT, null, {
		entitiesDir: path.join(ROOT, entities),
		junctionsDir: path.join(ROOT, junctions),
		relationshipsDir: path.join(ROOT, `${entities}/__none__`),
	}).relations;
	return projectEntityApiInputs(relations);
}

describe('entityClassGraph', () => {
	it('refuses a constructor delegate onto an owner that is not a junction, naming the method', () => {
		const input = inputsOf('test/smoke/fixtures-junction/entities', 'test/smoke/fixtures-junction/junctions').find((i) =>
			deriveEntityApiSurface(i).service.methods.some((m) => m.kind === 'junction_list'),
		)!;
		const surface = deriveEntityApiSurface(input);
		const fanOut = surface.service.methods.find((m) => m.kind === 'junction_list')!;
		const broken = {
			...surface,
			service: {
				...surface.service,
				methods: surface.service.methods.map((m) => (m === fanOut ? { ...m, delegatesTo: { ...m.delegatesTo!, entity: 'not_a_junction' } } : m)),
			},
		};
		expect(() => entityClassGraph(input, broken)).toThrow(
			`${surface.service.className}.${fanOut.name} (junction_list) delegates to 'not_a_junction', which is not a junction`,
		);
	});
});

const fan = (name: string) => ({
	junction: { name, serviceProperty: `${name}Service`, serviceClass: `${name}Service`, moduleClass: `${name}Module` },
	junctionModuleImport: `../${name}/${name}.module`,
});

/** A service with its own repository plus `extra` edges. */
function graphWith(extra: ClassGraph['edges']): ClassGraph {
	return {
		nodes: [{ id: 'ValueService', owner: 'value', ownerKind: 'entity', role: 'service', systems: [] }],
		edges: [{ from: 'ValueService', to: 'ValueRepository', toOwner: 'value', toOwnerKind: 'entity', reason: 'own' }, ...extra],
	};
}

const ctx = (over: Record<string, unknown> = {}) => ({
	entityName: 'value',
	serviceClass: 'ValueService',
	repositoryClass: 'ValueRepository',
	eavDefinitionEntity: 'definition',
	junctionFanOut: [fan('value_tag')],
	wiring: 'nest',
	...over,
});

describe('resolveServiceConstructorParams', () => {
	const eavDef = { from: 'ValueService', to: 'DefinitionRepository', toOwnerKind: 'entity' as const, reason: 'eav_definition' as const };
	const junction = { from: 'ValueService', to: 'ValueTagService', toOwner: 'value_tag', toOwnerKind: 'junction' as const, reason: 'junction_fan_out' as const };

	it("prints the graph's edges: the definition repository's deps field is the composition's name for it", () => {
		expect(resolveServiceConstructorParams(graphWith([{ ...eavDef, toOwner: 'definition' }]), ctx())).toEqual([
			{ property: 'repository', modifier: 'protected override readonly', type: 'ValueRepository', depsField: 'repository' },
			{ property: 'definitionRepo', modifier: 'private readonly', type: 'DefinitionRepository', depsField: 'definitionRepo' },
		]);
	});

	it('refuses an EAV definition owner the EAV block does not print, naming both', () => {
		expect(() => resolveServiceConstructorParams(graphWith([{ ...eavDef, toOwner: 'criterion' }]), ctx())).toThrow(
			"[codegen] 'value': the class graph's service takes 'criterion' (eav_definition), but the EAV block names 'definition' — the two derivations disagree.",
		);
	});

	it('a junction service is a constructor parameter under pattern-stack wiring, a Nest property otherwise', () => {
		expect(resolveServiceConstructorParams(graphWith([junction]), ctx()).map((p) => p.property)).toEqual(['repository']);
		expect(resolveServiceConstructorParams(graphWith([junction]), ctx({ wiring: 'pattern-stack' })).map((p) => p.property)).toEqual([
			'repository',
			'value_tagService',
		]);
	});

	it('the buses (LAYER-3): the event bus as a junction service is, the typed one in the constructor of both', () => {
		const graph = graphWith([]);
		graph.nodes[0]!.systems = ['event_bus', 'typed_event_bus'];
		expect(resolveServiceConstructorParams(graph, ctx())).toEqual([
			{ property: 'repository', modifier: 'protected override readonly', type: 'ValueRepository', depsField: 'repository' },
			{ property: 'typedEvents', modifier: '@Inject(TYPED_EVENT_BUS) private readonly', type: 'TypedEventBus', depsField: 'typedEvents' },
		]);
		expect(
			resolveServiceConstructorParams(graph, ctx({ wiring: 'pattern-stack' })).map((p) => `${p.modifier} ${p.property}: ${p.type}`),
		).toEqual([
			'protected override readonly repository: ValueRepository',
			'protected override readonly eventBus: ServiceEventBus | null',
			'private readonly typedEvents: TypedEventBus',
		]);
		graph.nodes[0]!.systems = ['db'];
		expect(() => resolveServiceConstructorParams(graph, ctx())).toThrow("ValueService takes the 'db' system, which service.ejs.t prints no parameter for.");
	});

	it('refuses a junction no fan-out block names', () => {
		expect(() => resolveServiceConstructorParams(graphWith([{ ...junction, toOwner: 'value_other' }]), ctx())).toThrow(
			"the class graph fans out to junction 'value_other', which no fan-out block names.",
		);
	});

	it('refuses an edge reason it prints no parameter for', () => {
		const stray = { from: 'ValueService', to: 'OtherService', toOwner: 'other', toOwnerKind: 'entity' as const, reason: 'route' as const };
		expect(() => resolveServiceConstructorParams(graphWith([stray]), ctx())).toThrow(
			"[codegen] 'value': ValueService takes OtherService (route), which service.ejs.t prints no parameter for.",
		);
	});
});

describe('resolveModuleImport', () => {
	const moduleCtx = {
		entityName: 'value',
		junctionFanOut: [fan('value_tag')],
		eavFieldValueModule: null,
		eavDefinition: { entity: 'definition', moduleClass: 'DefinitionsModule', importPath: '../definitions/definitions.module' },
		baseModule: null,
	};

	it("refuses an owner the module's local blocks do not name", () => {
		expect(() => resolveModuleImport('base', 'inherits', moduleCtx)).toThrow(
			"[codegen] 'value': the class graph reaches 'base' (inherits), whose module folder is unknown here.",
		);
		expect(() => resolveModuleImport('criterion', 'eav_definition', moduleCtx)).toThrow(
			"the class graph's module takes 'criterion' (eav_definition), but the EAV block names 'definition'",
		);
	});

	it('resolves each owner its blocks name', () => {
		expect(resolveModuleImport('definition', 'eav_definition', moduleCtx)).toEqual({
			moduleClass: 'DefinitionsModule',
			importPath: '../definitions/definitions.module',
		});
		expect(resolveModuleImport('value_tag', 'junction_fan_out', moduleCtx)).toEqual({
			moduleClass: 'value_tagModule',
			importPath: '../value_tag/value_tag.module',
		});
	});
});
