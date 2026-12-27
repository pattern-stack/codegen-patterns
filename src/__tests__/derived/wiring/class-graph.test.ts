/**
 * The class graph (PW-1): every fixture set's generated classes form a chain (no class cycle), the cycle check names
 * a cycle when there is one, and `moduleImports` files a module under its strongest reason, in Nest's import order.
 */
import { describe, expect, it } from 'bun:test';
import path from 'node:path';

import { deriveEntityApiSurface } from '../../../derived/api/entity';
import { repositoryClassName } from '../../../derived/api/names';
import { loadProjectApiContext, projectEntityApiInputs } from '../../../derived/api/project';
import { controllerOrder, moduleImports } from '../../../derived/wiring/classes';
import { ClassCycleError, contextCycles, orderClasses } from '../../../derived/wiring/order';
import { deriveProjectClassGraph } from '../../../derived/wiring/project';
import type { Route } from '../../../derived/api/types';
import type { ClassEdge, ClassEdgeReason, ClassGraph, ClassNode } from '../../../derived/wiring/types';

const ROOT = path.resolve(import.meta.dir, '../../../..');

/** Every fixture set a gate generates (baseline, junction, inheritance, scaffold, smoke, goldens). */
const SETS: Array<{ name: string; entities: string; junctions?: string }> = [
	{ name: 'baseline', entities: 'test/fixtures/entities' },
	{ name: 'inheritance', entities: 'test/fixtures/inheritance/entities' },
	{ name: 'scaffold', entities: 'test/scaffold/entities', junctions: 'test/scaffold/junctions' },
	{ name: 'relations-golden', entities: 'test/relations-golden/entities', junctions: 'test/relations-golden/junctions' },
	{ name: 'semantic-golden', entities: 'test/semantic-golden/entities', junctions: 'test/semantic-golden/junctions' },
	{ name: 'frontend-golden', entities: 'test/frontend-golden/entities' },
	{ name: 'smoke-junction', entities: 'test/smoke/fixtures-junction/entities', junctions: 'test/smoke/fixtures-junction/junctions' },
	{
		name: 'smoke-junction-cross-domain',
		entities: 'test/smoke/fixtures-junction-cross-domain/entities',
		junctions: 'test/smoke/fixtures-junction-cross-domain/junctions',
	},
	{ name: 'smoke-frontend', entities: 'test/smoke/fixtures-frontend/entities', junctions: 'test/smoke/fixtures-frontend/junctions' },
	// The one cross-context pattern-stack set, and the one with both EAV blocks (`lead: eav`, `field_value`).
	{ name: 'smoke-pattern-stack', entities: 'test/smoke/fixtures-pattern-stack', junctions: 'test/smoke/fixtures-pattern-stack-junctions' },
];

function load(set: (typeof SETS)[number]) {
	return loadProjectApiContext(ROOT, null, {
		entitiesDir: path.join(ROOT, set.entities),
		junctionsDir: path.join(ROOT, set.junctions ?? `${set.entities}/__none__`),
		relationshipsDir: path.join(ROOT, `${set.entities}/__none__`),
	}).relations;
}

describe('every fixture set’s classes form a chain', () => {
	for (const set of SETS) {
		it(`${set.name}: no class cycle, and every class a constructor takes is emitted`, () => {
			const { graph, order } = deriveProjectClassGraph(load(set));
			expect(graph.nodes.length).toBeGreaterThan(0);
			expect(order).toHaveLength(graph.nodes.length);
			const at = new Map(order.map((n, i) => [n.id, i]));
			for (const edge of graph.edges) expect(at.get(edge.to)!).toBeLessThan(at.get(edge.from)!);
		});
	}

	it('junction sets carry junction classes and fan-out edges', () => {
		const { graph } = deriveProjectClassGraph(load(SETS.find((s) => s.name === 'smoke-junction')!));
		expect(graph.nodes.some((n) => n.ownerKind === 'junction' && n.role === 'service')).toBe(true);
		expect(graph.edges.some((e) => e.reason === 'junction_fan_out')).toBe(true);
		expect(graph.edges.some((e) => e.reason === 'junction_end')).toBe(true);
	});

	it('the inheritance set carries the child → base repository edge', () => {
		const { graph } = deriveProjectClassGraph(load(SETS[1]!));
		expect(graph.edges.some((e) => e.reason === 'inherits')).toBe(true);
	});
});

// ── Synthetic graphs ──

const n = (id: string, owner: string, role: ClassNode['role'] = 'service'): ClassNode => ({
	id,
	owner,
	ownerKind: 'entity',
	role,
	systems: [],
});
const e = (from: string, to: string, toOwner: string, reason: ClassEdge['reason']): ClassEdge => ({
	from,
	to,
	toOwner,
	toOwnerKind: 'entity',
	reason,
});

describe('orderClasses', () => {
	it('names a cycle', () => {
		const graph: ClassGraph = {
			nodes: [n('A', 'a'), n('B', 'b'), n('C', 'c')],
			edges: [e('A', 'B', 'b', 'junction_end'), e('B', 'C', 'c', 'junction_end'), e('C', 'A', 'a', 'junction_end')],
		};
		expect(() => orderClasses(graph)).toThrow(ClassCycleError);
		expect(() => orderClasses(graph)).toThrow('A → B → C → A');
	});

	it('refuses a class that takes one nobody emits', () => {
		expect(() => orderClasses({ nodes: [n('A', 'a')], edges: [e('A', 'Ghost', 'ghost', 'junction_end')] })).toThrow(
			/A takes Ghost/,
		);
	});
});

describe('contextCycles', () => {
	it('reports a cycle between contexts once, and none for a DAG', () => {
		const graph: ClassGraph = {
			nodes: [n('A', 'a'), n('B', 'b'), n('C', 'c')],
			edges: [e('A', 'B', 'b', 'junction_end'), e('B', 'A', 'a', 'junction_end'), e('B', 'C', 'c', 'junction_end')],
		};
		const ctx = { a: 'crm', b: 'billing', c: 'ops' } as Record<string, string>;
		expect(contextCycles(graph, (o) => ctx[o])).toEqual([['billing', 'crm', 'billing']]);
		expect(contextCycles({ ...graph, edges: graph.edges.slice(1) }, (o) => ctx[o])).toEqual([]);
	});

	it('follows a chain through a context-less owner (a junction)', () => {
		const graph: ClassGraph = {
			nodes: [n('A', 'a'), n('J', 'j'), n('B', 'b'), n('K', 'k')],
			edges: [e('A', 'J', 'j', 'junction_fan_out'), e('J', 'B', 'b', 'junction_end'), e('B', 'K', 'k', 'junction_fan_out'), e('K', 'A', 'a', 'junction_end')],
		};
		const ctx = { a: 'crm', b: 'billing' } as Record<string, string>;
		expect(contextCycles(graph, (o) => ctx[o])).toEqual([['billing', 'crm', 'billing']]);
	});

	it('reports every cycle it walks once, starting from its smallest context', () => {
		const graph: ClassGraph = {
			nodes: [n('A', 'a'), n('B', 'b'), n('C', 'c')],
			edges: [
				e('A', 'B', 'b', 'junction_end'),
				e('B', 'C', 'c', 'junction_end'),
				e('C', 'A', 'a', 'junction_end'),
				e('A', 'C', 'c', 'junction_end'),
				e('C', 'B', 'b', 'junction_end'),
				e('B', 'A', 'a', 'junction_end'),
			],
		};
		const cycles = contextCycles(graph, (o) => o).map((c) => c.join(' '));
		expect(cycles).toEqual(['a b a', 'a b c a', 'b c b']);
	});

	it('stays fast on a densely linked set (no walk over every path)', () => {
		// 14 contexts, each taking every other: the number of simple cycles is astronomical; one walk is not.
		const names = Array.from({ length: 14 }, (_, i) => `c${String(i).padStart(2, '0')}`);
		const graph: ClassGraph = {
			nodes: names.map((x) => n(x, x)),
			edges: names.flatMap((x) => names.filter((y) => y !== x).map((y) => e(x, y, y, 'junction_end'))),
		};
		const started = performance.now();
		const cycles = contextCycles(graph, (o) => o);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(cycles.length).toBeGreaterThan(0);
		for (const c of cycles) expect(c[0]).toBe(c[c.length - 1]);
	});
});

describe('moduleImports', () => {
	it('files the base first and the EAV definition last, each owner once, others in first-appearance order', () => {
		const graph: ClassGraph = {
			nodes: [n('ChildRepository', 'child', 'repository'), n('ChildService', 'child')],
			edges: [
				e('ChildRepository', 'BaseRepository', 'base', 'inherits'),
				e('ChildService', 'ChildRepository', 'child', 'own'),
				e('ChildService', 'DefService', 'def', 'junction_fan_out'),
				e('ChildService', 'ZedService', 'zed', 'junction_fan_out'),
				e('ChildService', 'BaseService', 'base', 'junction_fan_out'),
				e('ChildService', 'AlphaService', 'alpha', 'junction_fan_out'),
				e('ChildService', 'DefRepository', 'def', 'eav_definition'),
			],
		};
		expect(moduleImports(graph, 'child').map((m) => `${m.reason}:${m.owner}`)).toEqual([
			'inherits:base',
			'junction_fan_out:zed',
			'junction_fan_out:alpha',
			'eav_definition:def',
		]);
	});
});

// ── LAYER-1 (ADR-049 §1): a service takes its own repository, and nothing of another entity's but the named exceptions ──

/**
 * Why a generated entity service may take a class that is not its own repository. Each row names the step that removes
 * it. Keyed by the edge reason, so `tsc` refuses a stale or misspelled one; every row must be used by a set below.
 */
const SERVICE_EDGE_EXCEPTIONS: Partial<Record<ClassEdgeReason, string>> = {
	junction_fan_out: 'a parent\'s service calls its junction\'s service until links become parts (ADR-048 step 5)',
	eav_field_values: 'an EAV entity\'s service takes FieldValueService until the owner\'s repository writes its custom fields (LAYER-4)',
	eav_definition: 'an EAV value table\'s service takes its definition entity\'s repository until LAYER-4',
};

/** Each entity service of a set, with its edges: `own` and every other. */
function serviceEdges(set: (typeof SETS)[number]) {
	const { graph } = deriveProjectClassGraph(load(set));
	return graph.nodes
		.filter((c) => c.role === 'service' && c.ownerKind === 'entity')
		.map((service) => ({ service, edges: graph.edges.filter((edge) => edge.from === service.id) }));
}

describe('a service takes only its own repository (LAYER-1)', () => {
	for (const set of SETS) {
		it(`${set.name}: every entity service's edges are its own repository or a named exception`, () => {
			for (const { service, edges } of serviceEdges(set)) {
				const own = edges.filter((edge) => edge.reason === 'own');
				expect(own.map((edge) => `${edge.toOwner}:${edge.to}`)).toEqual([`${service.owner}:${repositoryClassName(service.owner)}`]);
				for (const edge of edges.filter((x) => x.reason !== 'own')) {
					expect({ service: service.id, takes: edge.to, reason: edge.reason, allowed: edge.reason in SERVICE_EDGE_EXCEPTIONS }).toMatchObject({ allowed: true });
				}
			}
		});
	}

	it('is not vacuous: the sets have services with relationships, and every exception row is used', () => {
		const all = SETS.flatMap((set) => serviceEdges(set));
		expect(all.length).toBeGreaterThan(0);
		const seen = new Set(all.flatMap(({ edges }) => edges.map((edge) => edge.reason)).filter((reason) => reason !== 'own'));
		expect([...seen].sort()).toEqual(Object.keys(SERVICE_EDGE_EXCEPTIONS).sort());
		const related = SETS.flatMap((set) => projectEntityApiInputs(load(set))).filter(
			(i) => Object.keys(i.definition.relationships ?? {}).length > 0 || Object.keys(i.definition.roles ?? {}).length > 0,
		);
		expect(related.length).toBeGreaterThan(0);
	});
});

// ── LAYER-3: a write's events are its service's, in its service's transaction ──

describe('the systems a class takes (LAYER-3)', () => {
	const inputs = SETS.map((set) => ({ set, relations: load(set) }));

	for (const { set, relations } of inputs) {
		it(`${set.name}: every service takes the event bus, and the typed one exactly when it publishes; no use case takes either`, () => {
			const { graph } = deriveProjectClassGraph(relations);
			const publishers = new Set(
				projectEntityApiInputs(relations)
					.filter((i) => deriveEntityApiSurface(i).service.publishes.length > 0)
					.map((i) => i.definition.entity.name),
			);
			const eav = new Set(projectEntityApiInputs(relations).filter((i) => i.definition.eav).map((i) => i.definition.entity.name));
			for (const node of graph.nodes) {
				const expected = {
					repository: ['db'],
					service: ['event_bus', ...(publishers.has(node.owner) ? ['typed_event_bus'] : [])],
					// Two service calls in one transaction, until LAYER-4.
					use_case: eav.has(node.owner) && (node.useCaseKind === 'create' || node.useCaseKind === 'update') ? ['db'] : [],
					controller: [],
				}[node.role];
				expect({ class: node.id, systems: node.systems }).toEqual({ class: node.id, systems: expected as typeof node.systems });
			}
		});
	}

	it('is not vacuous: the sets have a publisher, a junction service and an EAV write', () => {
		const nodes = inputs.flatMap(({ relations }) => deriveProjectClassGraph(relations).graph.nodes);
		expect(nodes.some((n) => n.role === 'service' && n.systems.includes('typed_event_bus'))).toBe(true);
		expect(nodes.some((n) => n.role === 'service' && n.ownerKind === 'junction')).toBe(true);
		expect(nodes.some((n) => n.role === 'use_case' && n.systems.includes('db'))).toBe(true);
	});
});

// ── The controllers' order (H-1c: the parity gate found `GET /accounts/search` answered by `/accounts/:id`) ──

const route = (controller: string, verb: Route['verb'], path: string): Route =>
	({ controller, verb, path, handler: 'h', useCase: 'U', origin: { kind: 'derived' } }) as unknown as Route;

describe('controllerOrder', () => {
	it('puts a controller before one whose `:param` route would answer its static route', () => {
		const routes = [
			route('AccountController', 'GET', '/accounts'),
			route('AccountController', 'GET', '/accounts/:id'),
			route('AccountSearchController', 'GET', '/accounts/search'),
		];
		expect(controllerOrder(routes)).toEqual(['AccountSearchController', 'AccountController']);
	});

	it('keeps the order of their first route otherwise (another verb, another depth)', () => {
		const routes = [
			route('AController', 'PATCH', '/accounts/:id'),
			route('BController', 'GET', '/accounts/search'),
			route('BController', 'GET', '/accounts/search/deep'),
		];
		expect(controllerOrder(routes)).toEqual(['AController', 'BController']);
	});

	it('refuses two controllers that each need to come first', () => {
		const routes = [
			route('AController', 'GET', '/x/:id'),
			route('AController', 'GET', '/y/static'),
			route('BController', 'GET', '/x/static'),
			route('BController', 'GET', '/y/:id'),
		];
		expect(() => controllerOrder(routes)).toThrow(/AController, BController/);
	});

	const shadows = (a: Route, b: Route) => {
		const [p, q] = [a.path.split('/'), b.path.split('/')];
		return a.verb === b.verb && p.length === q.length && p.every((seg, i) => seg === q[i] || seg.startsWith(':'));
	};
	let multiController = 0;
	for (const set of SETS) {
		it(`${set.name}: no module lists a controller whose route an earlier controller's route would answer`, () => {
			const relations = load(set);
			const { graph } = deriveProjectClassGraph(relations);
			for (const input of projectEntityApiInputs(relations)) {
				const routes = deriveEntityApiSurface(input).http.routes;
				const controllers = graph.nodes.filter((c) => c.role === 'controller' && routes.some((r) => r.controller === c.id));
				if (controllers.length > 1) multiController++;
				controllers.forEach((earlier, i) => {
					for (const later of controllers.slice(i + 1)) {
						for (const a of routes.filter((r) => r.controller === earlier.id)) {
							for (const b of routes.filter((r) => r.controller === later.id)) {
								expect({ answers: `${a.verb} ${a.path}`, meant: `${b.verb} ${b.path}`, shadowed: shadows(a, b) && !shadows(b, a) }).toMatchObject({ shadowed: false });
							}
						}
					}
				});
			}
		});
	}
	it('some fixture set has an entity with more than one controller (the property above is not vacuous)', () => {
		expect(multiController).toBeGreaterThan(0);
	});
});
