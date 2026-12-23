/**
 * NAME-0 (#630) — a backend entity names every OTHER entity it references
 * from that entity's own YAML (`plural:`, `context:`), never by re-pluralizing
 * the target's name at emit time.
 *
 * The two shapes a re-derivation gets wrong:
 *   - `person` declares `plural: persons`; `pluralize('person')` is `people`.
 *   - `crew` declares `context: org`, so its folder is `modules/org/crews/`,
 *     not a flat sibling.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';
import { withEntities } from './_entity-lookup';

const TEMPLATES = path.resolve(import.meta.dir, '../../../templates/entity/new/backend');

function render(template: string, locals: Record<string, unknown>): string {
	const source = fs.readFileSync(path.join(TEMPLATES, template), 'utf8');
	const body = source.replace(/^---\n[\s\S]*?\n---\n/, '');
	return ejs.render(body, locals, { rmWhitespace: false });
}

const PERSON = { name: 'person', plural: 'persons' };
const CREW = { name: 'crew', plural: 'crews', context: 'org' };
const CRITERION = { name: 'criterion', plural: 'criterions', context: 'meta' };
const GAME_LOG = { name: 'game_log', plural: 'game_logs' };
const lookup = entityLookupFrom([PERSON, CREW, CRITERION, GAME_LOG]);

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Locals = Record<string, any>;
function localsFor(
	entity: Record<string, unknown>,
	extra: Record<string, unknown> = {},
	base: Record<string, unknown> = {},
): Locals {
	return buildBackendLocals(
		{
			entity: { ...entity },
			fields: { name: { type: 'string', required: true } },
			relationships: {},
			behaviors: ['timestamps'],
			...extra,
		},
		{ ...withEntities(), modulesDir: 'src/modules', entityLookup: lookup, ...base },
	) as Locals;
}

// A flat entity with an FK to each shape.
const badge = () =>
	localsFor(
		{ name: 'badge', plural: 'badges' },
		{
			relationships: {
				holder: { type: 'belongs_to', target: 'person', foreign_key: 'holder_person_id' },
				crew: { type: 'belongs_to', target: 'crew', foreign_key: 'crew_id' },
			},
		},
	);

describe('belongs_to', () => {
	it("takes the table export from the target's declared plural", () => {
		const holder = badge().belongsTo.find((r: Locals) => r.relatedEntity === 'person');
		expect(holder.relatedTable).toBe('persons');
		expect(holder.importPath).toBe('../persons/person.entity');
	});

	it("addresses a context:-nested target at its own folder", () => {
		const crew = badge().belongsTo.find((r: Locals) => r.relatedEntity === 'crew');
		expect(crew.relatedTable).toBe('crews');
		expect(crew.importPath).toBe('../org/crews/crew.entity');
	});

	it('from a nested entity, climbs out of its context to a flat target', () => {
		const locals = localsFor(
			CREW,
			{ relationships: { lead: { type: 'belongs_to', target: 'person', foreign_key: 'lead_person_id' } } },
		);
		expect(locals.belongsTo[0].importPath).toBe('../../persons/person.entity');
	});

	it('renders the resolved names into entity, service and module', () => {
		const locals = badge();
		const entity = render('entity.ejs.t', locals);
		expect(entity).toContain("import { persons } from '../persons/person.entity';");
		expect(entity).toContain("import { crews } from '../org/crews/crew.entity';");
		expect(entity).toContain('.references((): AnyPgColumn => persons.id');
		expect(entity).toContain('.references((): AnyPgColumn => crews.id');
		expect(entity).not.toContain('people');

		// LAYER-1: a relationship reaches neither the service nor the module. Related rows come through the
		// repository's typed `with`, which names the target in the relations manifest, not by import.
		const service = render('service.ejs.t', locals);
		expect(service).not.toContain('PersonRepository');
		expect(service).not.toContain('crew.entity');
		expect(render('module.ejs.t', locals)).not.toContain('CrewsModule');
	});

	it('a target with no entity YAML is a generation error naming it', () => {
		expect(() =>
			localsFor(
				{ name: 'badge', plural: 'badges' },
				{ relationships: { owner: { type: 'belongs_to', target: 'ghost', foreign_key: 'ghost_id' } } },
			),
		).toThrow("'badge' references 'ghost', which has no entity YAML — no YAML under <in-memory> declares");
	});

	it('a self-reference needs no lookup', () => {
		const locals = localsFor(
			{ name: 'badge', plural: 'badges' },
			{ relationships: { parent: { type: 'belongs_to', target: 'badge', foreign_key: 'parent_badge_id' } } },
			{ entityLookup: entityLookupFrom([]) },
		);
		expect(locals.belongsTo[0]).toMatchObject({ isSelfFk: true, relatedTable: 'badges' });
	});
});

describe('has_many', () => {
	it('gives the service no method and no import, whatever is on disk (LAYER-1)', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'name0-'));
		tmpDirs.push(root);
		const rels = { members: { type: 'has_many', target: 'person', foreign_key: 'crew_id' } };
		const renderBoth = () => {
			const locals = localsFor(CREW, { relationships: rels }, { modulesDir: `${root}/modules` });
			return { service: render('service.ejs.t', locals), module: render('module.ejs.t', locals) };
		};
		const before = renderBoth();
		expect(before.service).not.toContain('members(');
		expect(before.service).not.toContain('PersonRepository');
		expect(before.module).not.toContain('PersonsModule');

		// The target's generated file used to switch the method on (#815). It changes nothing now.
		fs.mkdirSync(path.join(root, 'modules', 'persons'), { recursive: true });
		fs.writeFileSync(path.join(root, 'modules', 'persons', 'person.entity.ts'), '');
		expect(renderBoth()).toEqual(before);
	});

	it('a target with no entity YAML is not an error', () => {
		const rels = { ghosts: { type: 'has_many', target: 'ghost', foreign_key: 'crew_id' } };
		expect(() => localsFor(CREW, { relationships: rels })).not.toThrow();
	});
});

describe('field-level foreign_key: <table>.<column>', () => {
	it('imports from the entity whose YAML declares that table — not singularize(table)', () => {
		const locals = localsFor(
			{ name: 'badge', plural: 'badges' },
			{ fields: { holder_id: { type: 'uuid', foreign_key: 'persons.id' } } },
		);
		expect(locals.fieldFkImports).toEqual([
			{ relatedTable: 'persons', importPath: '../persons/person.entity' },
		]);
	});

	it('a table no entity YAML declares is a generation error', () => {
		expect(() =>
			localsFor(
				{ name: 'badge', plural: 'badges' },
				{ fields: { holder_id: { type: 'uuid', foreign_key: 'people.id' } } },
			),
		).toThrow(
			"the table 'people' is not owned by any entity YAML (no YAML under <in-memory> resolves to the SQL table " +
				"'people' — a `table: people`, or a `plural:` that is 'people' under the table prefix ''). " +
				"Either declare that entity (a YAML whose SQL table is 'people'), or drop the column-level `foreign_key:`",
		);
	});
});

describe('eav_definition_table', () => {
	it("names the definition module from the definition entity's YAML", () => {
		const locals = localsFor(
			{ name: 'criterion_value', plural: 'criterion_values', pattern: 'Metadata' },
			{
				eav_value_table: true,
				eav_definition_table: 'criterion',
				fields: {
					entity_type: { type: 'string', required: true },
					entity_id: { type: 'uuid', required: true },
					field_definition_id: { type: 'uuid', required: true },
					user_id: { type: 'uuid', required: true },
					value: { type: 'json', required: true },
				},
			},
		);
		expect(locals.eavDefinitionEntityPlural).toBe('criterions');
		expect(locals.eavDefinitionImportDir).toBe('../meta/criterions');
		expect(render('module.ejs.t', locals)).toContain(
			"import { CriterionsModule } from '../meta/criterions/criterions.module';",
		);
		expect(render('service.ejs.t', locals)).toContain(
			"import { CriterionRepository } from '../meta/criterions/criterion.repository';",
		);
	});
});

describe('a service takes only its own repository (LAYER-1)', () => {
	// `person` both belongs_to `crew` and has_many `crew`: before LAYER-1 its service took `CrewRepository` (#632).
	const both = () =>
		localsFor(PERSON, {
			relationships: {
				crew: { type: 'belongs_to', target: 'crew', foreign_key: 'crew_id' },
				led_crews: { type: 'has_many', target: 'crew', foreign_key: 'lead_person_id' },
			},
		});

	it('the service imports and takes no other repository, and has no relation method', () => {
		const service = render('service.ejs.t', both());
		expect(service).not.toContain('CrewRepository');
		expect(service).not.toContain('crewRepo');
		expect(service).not.toContain('async crew(');
		expect(service).not.toContain('led_crews(');
		const constructor = service.slice(service.indexOf('  constructor('), service.indexOf('  ) {'));
		expect(constructor.split('\n').filter((line) => line.includes('readonly'))).toEqual([
			'    protected override readonly repository: PersonRepository,',
		]);
	});

	it('the repository keeps the FK finder, the one read a relationship still derives', () => {
		expect(both().apiSurface.repository.methods.filter((m: Locals) => m.kind === 'fk_finder').map((m: Locals) => m.name)).toEqual([
			'findByCrewId',
		]);
	});

	it("the module imports no other entity's module", () => {
		expect(render('module.ejs.t', both())).not.toContain('CrewsModule');
	});

	it('an EAV value table still takes its definition repository, once, also when a belongs_to reaches it', () => {
		const locals = localsFor(
			{ name: 'criterion_value', plural: 'criterion_values', pattern: 'Metadata' },
			{
				eav_value_table: true,
				eav_definition_table: 'criterion',
				fields: {
					entity_type: { type: 'string', required: true },
					entity_id: { type: 'uuid', required: true },
					user_id: { type: 'uuid', required: true },
					value: { type: 'json', required: true },
				},
				relationships: {
					criterion: { type: 'belongs_to', target: 'criterion', foreign_key: 'field_definition_id' },
				},
			},
		);
		const service = render('service.ejs.t', locals);
		expect(
			service.split("import { CriterionRepository } from '../meta/criterions/criterion.repository';").length - 1,
		).toBe(1);
		expect(service.split(': CriterionRepository,').length - 1).toBe(1);
		expect(service).toContain('private readonly definitionRepo: CriterionRepository,');
		expect(service).toContain('this.definitionRepo.list()');
		const module = render('module.ejs.t', locals);
		expect(module.split("import { CriterionsModule } from '../meta/criterions/criterions.module';").length - 1).toBe(1);
	});
});

describe('every FK callback is annotated (#631)', () => {
	it('a cross-entity belongs_to FK carries AnyPgColumn, and the type is imported', () => {
		const entity = render('entity.ejs.t', badge());
		expect(entity).toContain('type AnyPgColumn,');
		expect(entity).not.toContain('.references(() =>');
	});

	it('a cross-entity field-level foreign_key carries AnyPgColumn', () => {
		const locals = localsFor(
			{ name: 'badge', plural: 'badges' },
			{ fields: { holder_id: { type: 'uuid', foreign_key: 'persons.id' } } },
		);
		expect(locals.hasFk).toBe(true);
		const entity = render('entity.ejs.t', locals);
		expect(entity).toContain("holderId: uuid('holder_id').references((): AnyPgColumn => persons.id),");
		expect(entity).toContain('type AnyPgColumn,');
	});

	it('a table with no FK column does not import AnyPgColumn', () => {
		const locals = localsFor({ name: 'badge', plural: 'badges' });
		expect(locals.hasFk).toBe(false);
		expect(render('entity.ejs.t', locals)).not.toContain('AnyPgColumn');
	});
});
