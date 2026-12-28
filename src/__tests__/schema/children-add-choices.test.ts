/**
 * `children_add_choices: true` (LADDER-1): a base's kinds are its own and its children's, so a kind is added by adding a
 * file. The list is completed where a set is loaded; every reader below is one that reads `choices` and knows no rule.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';

import { buildDomainGraph } from '../../analyzer/graph-builder';
import { buildManifest } from '../../analyzer/manifest';
import { serializeDomainGraph } from '../../analyzer/serialize-graph';
import type { ParsedEntity } from '../../analyzer/types';
import { deriveFieldMeta } from '../../emitters/frontend/field-meta';
import { entityTableColumns } from '../../derived/tables/entity';
import { loadEntityDefinitions } from '../../emitters/relations/load-context';
import { loadEntities } from '../../parser/load-entities';
import { validateInheritance } from '../../parser/validate-inheritance';
import { baseOnlyKinds, discriminatorKindsOf } from '../../schema/inheritance';
import type { DefinitionSet } from '../derived/_inputs';
import { backendLocalsFor } from '../derived/_render';
import { schemaIssues, type RawYaml } from '../parser/inheritance-family';

const RULE = {
	entity: { name: 'rule', plural: 'rules' },
	discriminator: 'kind',
	fields: { kind: { type: 'enum', choices: ['always', 'never', 'price'], children_add_choices: true, required: true } },
};
const child = (name: string, as: string): RawYaml => ({
	entity: { name, plural: `${name}s` },
	inherits: { base: 'rule', as },
	fields: { note: { type: 'string', nullable: true } },
});
const SET: RawYaml[] = [
	RULE,
	child('weight_rule', 'weight'),
	child('price_rule', 'price'), // the base lists it already
	child('badge_rule', 'badge'),
	{ entity: { name: 'rule_kind_label', plural: 'rule_kind_labels' }, fields: { kind: { type: 'enum', choices_of: 'rule.kind', required: true } } },
];
const OPTIONS = { tenancyColumn: 'tenant_id', syncMode: 'api' } as const;
/** The base's own, in its order; then the children's, by name. */
const ALL = ['always', 'never', 'price', 'badge', 'weight'];

let dir: string;
let entities: ParsedEntity[];
beforeAll(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'children-add-choices-'));
	for (const raw of SET) writeFileSync(path.join(dir, `${raw.entity.name}.yaml`), stringify(raw));
	entities = loadEntities(dir, { tablePrefix: '', nonEntityDirs: [] }).entities;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const kindOf = (list: readonly ParsedEntity[]) => list.find((e) => e.name === 'rule')?.fields.get('kind');

describe('every reader of a set sees the whole list', () => {
	it('the parsed model, the frontend metadata, the graph and the manifest', async () => {
		const kind = kindOf(entities);
		expect(kind?.choices).toEqual(ALL);
		expect(deriveFieldMeta(kind!).choices).toEqual(ALL);
		const graph = buildDomainGraph(entities);
		expect(serializeDomainGraph(graph, { tenancyColumn: 'tenant_id' }).entities.rule?.fields.kind?.choices).toEqual(ALL);
		const manifest = await buildManifest({ entities, graph, statistics: {} } as never, [], dir, null);
		expect(manifest.entities.rule?.fields.kind?.choices).toEqual(ALL);
	});
	it('the raw definitions: the kinds of the base, and the ones its own create accepts', () => {
		const definitions = loadEntityDefinitions(dir, []);
		const kinds = discriminatorKindsOf(definitions.get('rule')!, definitions.values());
		expect(kinds).toEqual(ALL);
		expect(baseOnlyKinds(kinds!, ['weight', 'price', 'badge'])).toEqual(['always', 'never']);
	});
	it("a table's columns, which the templates and the feeds both read", () => {
		const definitions = loadEntityDefinitions(dir, []);
		const choices = (name: string) =>
			entityTableColumns({
				definition: definitions.get(name)!,
				definitionOf: (other) => definitions.get(other)!,
				tenancyColumn: 'tenant_id',
				behaviorsTimezone: true,
			}).find((column) => column.name === 'kind')?.choices;
		expect(choices('rule')).toEqual(ALL);
		expect(choices('rule_kind_label')).toEqual(ALL);
	});
	it('nothing is wrong with the set', () => {
		expect(validateInheritance(entities, OPTIONS).filter((i) => i.severity === 'error')).toEqual([]);
	});
	it('two children with one kind are still refused', () => {
		const twice = entities.map((e) => (e.name === 'badge_rule' ? { ...e, inherits: { base: 'rule', as: 'weight' } } : e));
		expect(validateInheritance(twice, OPTIONS).map((i) => i.message).join('\n')).toContain('R2');
	});
});

describe('the column is text: a kind and its table arrive in one migration, where Postgres refuses a new enum value', () => {
	const locals = (name: string) =>
		backendLocalsFor({ entities: SET, junctions: [] } as unknown as DefinitionSet, name) as {
			processedFields: { name: string; drizzleChain: string }[];
			tableConstraints: { expr: string }[];
			drizzleImports: string[];
			inheritedKeyColumns: { line: string }[];
		};
	const list = ALL.map((kind) => `'${kind}'`).join(', ');

	const checks = (name: string) => locals(name).tableConstraints.map((c) => c.expr).filter((expr) => expr.includes('_in'));

	it('on the base, held by one check over the whole list', () => {
		const rule = locals('rule');
		expect(rule.processedFields.find((f) => f.name === 'kind')?.drizzleChain).toBe(`text('kind', { enum: [${list}] }).notNull()`);
		expect(checks('rule')).toEqual([`check('rules_kind_in', sql\`\${tCols.kind} IN (${list})\`)`]);
		expect(rule.drizzleImports).toContain('text');
	});
	it('on a child, its own kind and no other: a sibling added later changes nothing here', () => {
		expect(checks('badge_rule')).toEqual([]);
		expect(locals('badge_rule').inheritedKeyColumns[0]?.line).toBe("kind: text('kind', { enum: ['badge'] }).notNull().default('badge')");
	});
	it('on a field that takes its choices from it', () => {
		const label = locals('rule_kind_label');
		expect(label.processedFields.find((f) => f.name === 'kind')?.drizzleChain).toBe(`text('kind', { enum: [${list}] }).notNull()`);
		expect(checks('rule_kind_label')).toEqual([`check('rule_kind_labels_kind_in', sql\`\${tCols.kind} IN (${list})\`)`]);
	});
});

describe('where it is refused', () => {
	const withField = (name: string, field: RawYaml) => ({ ...RULE, fields: { ...RULE.fields, [name]: field } });
	it('on a field that is not the discriminator', () => {
		expect(schemaIssues(withField('status', { type: 'enum', choices: ['open'], children_add_choices: true }))).toEqual([
			"'rule.status' is not a discriminator, so no child can add to its choices: remove children_add_choices.",
		]);
	});
	it('with no choices of its own', () => {
		expect(schemaIssues(withField('kind', { type: 'enum', choices_of: 'label.kind', children_add_choices: true, required: true }))).toContain(
			"'rule.kind' adds its children's kinds to its own: list its own under 'choices:'.",
		);
	});
});
