/**
 * VERSION-1 — what `version_of` makes the generator say: the columns and constraints as facts, the operations in the
 * derived surface, the tree and the live edge in the relations manifest, and what an owner's whole read leaves out.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { VERSION_STATES } from '../../../runtime/base-classes/version-states';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../derived/api/project';
import { VERSION_OPERATIONS } from '../../derived/api/versions';
import { deriveVersionConstraints } from '../../derived/constraints/versions';
import { deriveTableColumns } from '../../derived/tables/columns';
import { buildRelationGraph } from '../../emitters/relations/build-graph';
import { buildIncludeAllowlists } from '../../emitters/relations/build-includes';
import { buildRelationsManifest } from '../../emitters/relations/emit-manifest';
import { drizzlePostgresConstraints } from '../../targets/drizzle/postgres/constraints';

const FILES: Record<string, string> = {
	form: 'entity: { name: form, plural: forms }\nfields: { title: { type: string, required: true } }\n',
	form_version:
		'entity: { name: form_version, plural: form_versions }\nbehaviors: [timestamps]\nfields: { intro: { type: string } }\n' +
		'relationships: { form: { type: version_of, target: form, foreign_key: form_id, inverse: versions } }\n',
	question:
		'entity: { name: question, plural: questions }\nfields: { text: { type: string } }\n' +
		'relationships: { form_version: { type: part_of, target: form_version, foreign_key: form_version_id, inverse: questions } }\n',
};

function project(over: Partial<typeof FILES> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'versions-'));
	for (const [name, yaml] of Object.entries({ ...FILES, ...over })) fs.writeFileSync(path.join(dir, `${name}.yaml`), yaml!);
	return loadProjectApiContext('/app/src', null, {
		entitiesDir: dir,
		junctionsDir: '/nonexistent/junctions',
		relationshipsDir: '/nonexistent/relationships',
	});
}

describe('the columns and constraints of a version', () => {
	const none = {
		isChild: false,
		inherited: null,
		matched: [],
		belongsTo: [],
		fields: [],
		version: null,
		externalIdTracking: false,
		tenant: null,
		timestamps: null,
		softDelete: null,
	} as const;

	it('five nullable columns, after the declared fields, following the project’s timestamp setting', () => {
		const cols = deriveTableColumns({ ...none, version: { withTimezone: false } }).filter((c) => c.origin === 'version');
		expect(cols.map((c) => [c.name, c.kind, c.nullable, c.withTimezone])).toEqual([
			['number', 'integer', true, null],
			['label', 'string', true, null],
			['frozen_at', 'instant', true, false],
			['live_from', 'instant', true, false],
			['live_until', 'instant', true, false],
		]);
		expect(deriveTableColumns(none).some((c) => c.origin === 'version')).toBe(false);
	});

	it('one draft, one waiting and one live version per owner, from VERSION_STATES, and a number used once', () => {
		const { uniques, checks } = deriveVersionConstraints({ table: 'form_versions', owner: 'form', key: { column: 'form_id', prop: 'formId' } });
		const text = [
			...uniques.map((u) => drizzlePostgresConstraints.unique(u.fact, 't').expr),
			...checks.map((c) => drizzlePostgresConstraints.check(c.fact, 't')),
		];
		expect(text).toEqual([
			"uniqueIndex('form_versions_one_draft_uniq').on(t.formId).where(sql`${t.frozenAt} IS NULL`)",
			"uniqueIndex('form_versions_one_waiting_uniq').on(t.formId).where(sql`${t.frozenAt} IS NOT NULL AND ${t.liveFrom} IS NULL`)",
			"uniqueIndex('form_versions_one_live_uniq').on(t.formId).where(sql`${t.liveFrom} IS NOT NULL AND ${t.liveUntil} IS NULL`)",
			"uniqueIndex('form_versions_form_id_number_uniq').on(t.formId, t.number)",
			"check('form_versions_numbered_check', sql`(${t.number} IS NULL) = (${t.frozenAt} IS NULL)`)",
			"check('form_versions_live_check', sql`${t.liveFrom} IS NULL OR ${t.frozenAt} IS NOT NULL`)",
			"check('form_versions_until_check', sql`${t.liveUntil} IS NULL OR (${t.liveFrom} IS NOT NULL AND ${t.liveUntil} >= ${t.liveFrom})`)",
		]);
		// Every state but the last has a unique: an owner has any number of past versions.
		expect(uniques.filter((u) => u.fact.where).map((u) => u.fact.name.split('_one_')[1])).toEqual(
			Object.keys(VERSION_STATES).filter((s) => s !== 'past').map((s) => `${s}_uniq`),
		);
	});
});

describe('the operations in the derived surface', () => {
	const names = VERSION_OPERATIONS.map((o) => o.name);
	const operationsOf = (over: Partial<typeof FILES> = {}) => {
		const { entities } = deriveProjectApiSurface(project(over));
		const of = (entity: string, layer: 'repository' | 'service') =>
			entities[entity]![layer].methods.filter((m) => m.kind === 'version_operation').map((m) => m.name);
		return { entities, of };
	};

	it('are the version’s, on both layers, caused by its version_of; its owner and its parts have none', () => {
		const { entities, of } = operationsOf();
		expect([of('form_version', 'repository'), of('form_version', 'service')]).toEqual([names, names]);
		for (const other of ['form', 'question']) expect([of(other, 'repository'), of(other, 'service')]).toEqual([[], []]);
		for (const m of entities['form_version']!.service.methods.filter((x) => x.kind === 'version_operation')) {
			expect(m.origin).toMatchObject({ from: 'yaml', at: { path: ['relationships', 'form'] } });
			expect(m.delegatesTo).toEqual({ entity: 'form_version', layer: 'repository', method: m.name });
			expect(m.returns).toBe('one');
		}
	});

	it('`generate: { writes: false }` closes them on the service, and leaves them on the repository', () => {
		const { of } = operationsOf({ form_version: `${FILES.form_version}generate: { writes: false }\n` });
		expect([of('form_version', 'repository'), of('form_version', 'service')]).toEqual([names, []]);
	});
});

describe('the relations manifest', () => {
	it('has the tree once, an owner’s two edges, and the state as the live edge’s own filter', () => {
		const ctx = project().relations;
		const graph = buildRelationGraph(ctx);
		const forms = graph.tables.find((t) => t.table === 'forms')!.edges;
		expect(forms.map((e) => [e.key, e.cardinality, e.optional, e.versionState])).toEqual([
			['liveVersion', 'one', true, 'live'],
			['versions', 'many', undefined, undefined],
		]);
		expect(new Set(forms.map((e) => e.origin))).toEqual(new Set(['form_version.relationships.form']));

		const text = buildRelationsManifest(graph);
		expect(text).toContain("import { versionIs, type VersionTree } from '@shared/base-classes/versions';");
		expect(text).toContain(
			"liveVersion: r.one.form_versions({ from: r.forms.id, to: r.form_versions.formId, optional: true, where: { RAW: (t) => versionIs(t, 'live') } }),",
		);
		expect(text).toContain(
			[
				'export const FORM_VERSIONS_TREE: VersionTree = {',
				"\tentity: 'form_version',",
				'\ttable: schema.form_versions,',
				'\ttimestamps: true,',
				"\towner: { entity: 'form', table: schema.forms, key: 'formId' },",
				'\tparts: [',
				"\t\t{ entity: 'question', table: schema.questions, key: 'formVersionId', of: schema.form_versions, refs: [], timestamps: false },",
				'\t],',
				'};',
			].join('\n'),
		);
	});

	it('prints a part’s keys to other rows of its version, by property and table', () => {
		const next = 'relationships: { next: { type: belongs_to, target: question, foreign_key: next_id, on_delete: cascade, nullable: true }, ';
		const ctx = project({ question: FILES.question!.replace('relationships: { ', next) }).relations;
		expect(buildRelationsManifest(buildRelationGraph(ctx))).toContain("of: schema.form_versions, refs: [{ key: 'nextId', of: schema.questions }], timestamps: false },");
	});

	it('prints both trees when a version refers to a version of something else, and neither holds the other', () => {
		const ctx = project({
			tax_table: 'entity: { name: tax_table, plural: tax_tables }\nfields: { name: { type: string } }\n',
			tax_table_version:
				'entity: { name: tax_table_version, plural: tax_table_versions }\nfields: { rate: { type: integer } }\n' +
				'relationships: { tax_table: { type: version_of, target: tax_table, foreign_key: tax_table_id, inverse: versions } }\n',
			form_version: FILES.form_version!.replace('relationships: { ', 'relationships: { priced_with: { type: belongs_to, target: tax_table_version, foreign_key: priced_with_id }, '),
		}).relations;
		const text = buildRelationsManifest(buildRelationGraph(ctx));
		expect(text).toMatch(/export const FORM_VERSIONS_TREE: VersionTree = \{[^;]*parts: \[\n\t\t\{ entity: 'question'[^\n]*\n\t\],/);
		expect(text).toMatch(/export const TAX_TABLE_VERSIONS_TREE: VersionTree = \{[^;]*parts: \[\],/);
		expect(text).toContain('pricedWith: r.one.tax_table_versions(');
	});

	it('ANDs the state to the target’s scope when it has one', () => {
		const scoped = (yaml: string) => `${yaml}tenant_scoped: true\n`.replace('fields: { ', 'fields: { tenant_id: { type: uuid, required: true }, ');
		const ctx = project({ form: scoped(FILES.form!), form_version: scoped(FILES.form_version!), question: scoped(FILES.question!) }).relations;
		const text = buildRelationsManifest(buildRelationGraph(ctx));
		expect(text).toContain("import { and, defineRelations } from 'drizzle-orm';");
		expect(text).toContain("where: { RAW: (t) => and(hopScope(t, FORM_VERSIONS_SCOPE, 'forms.liveVersion'), versionIs(t, 'live'))! }");
	});

	it('prints nothing of versions for a set with none', () => {
		const text = buildRelationsManifest(buildRelationGraph(project({ form_version: FILES.form_version!.replace('version_of', 'part_of') }).relations));
		expect(text).not.toContain('versionIs');
		expect(text).not.toContain('VersionTree');
	});

	it('throws on a tree with no copy order, rather than print repositories that guard nothing', () => {
		const ctx = project({
			question: FILES.question!.replace('relationships: { ', 'relationships: { first: { type: belongs_to, target: answer, foreign_key: first_id, on_delete: cascade, nullable: true }, '),
			answer:
				'entity: { name: answer, plural: answers }\nfields: { text: { type: string } }\n' +
				'relationships: { question: { type: part_of, target: question, foreign_key: question_id, inverse: answers } }\n',
		}).relations;
		expect(() => buildRelationGraph(ctx)).toThrow("'form_version' has no copy order: question, answer refer to each other in a circle");
	});
});

describe('an owner’s whole read leaves its versions out, so an include may name them', () => {
	it('allows versions and live_version in api.includes, and still refuses parts the read already carries', () => {
		const allow = (paths: string, form = FILES.form!) => {
			const ctx = project({ form: `${form}api: { includes: { find_by_id: { paths: [${paths}], max_depth: 2 } } }\n` }).relations;
			return buildIncludeAllowlists(ctx, buildRelationGraph(ctx)).find((e) => e.entity === 'form')!.routes[0]!.paths.map((p) => p.path);
		};
		expect(allow('versions, live_version.questions')).toEqual(['liveVersion', 'liveVersion.questions', 'versions']);

		const ctx = project({
			form_version: `${FILES.form_version}api: { includes: { find_by_id: { paths: [questions], max_depth: 1 } } }\n`,
		}).relations;
		expect(() => buildIncludeAllowlists(ctx, buildRelationGraph(ctx))).toThrow("'questions' names parts");

		// Rows that are only ever added are left out of that read, so an include may name them.
		const logged = project({
			form_version: `${FILES.form_version}api: { includes: { find_by_id: { paths: [questions], max_depth: 1 } } }\n`,
			question: `${FILES.question}insert_only: true\n`,
		}).relations;
		const routes = buildIncludeAllowlists(logged, buildRelationGraph(logged)).find((e) => e.entity === 'form_version')!.routes;
		expect(routes[0]!.paths.map((p) => p.path)).toEqual(['questions']);
	});
});
