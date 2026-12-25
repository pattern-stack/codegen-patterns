/**
 * The entity that defines custom fields, and its options, have columns no YAML declares (FIELDS-1). Every place that
 * loads a set of entities adds them through `withCustomFieldColumns`; a place that forgets would generate wrong files
 * without a word, so each of the five is asked here.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { createEntityLookup, entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';
import { loadEntityDefinitions } from '../../emitters/relations/load-context';
import { loadEntities } from '../../parser/load-entities';
import { listEntityYamls } from '../../utils/find-yaml-files';
import { loadEntitiesFromYaml } from '../../utils/yaml-loader';
import { exampleDefinitions, writeExample } from '../_custom-fields';
import { withEntities } from '../backend/_entity-lookup';

const dir = mkdtempSync(join(tmpdir(), 'custom-fields-loaders-'));
const entitiesDir = writeExample(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Row = [name: string, type: string, choices: readonly string[] | null];

/** Declared and added fields, as every loader must give them. */
const EXPECTED: Record<'field_definition' | 'field_option', Row[]> = {
	field_definition: [
		['tenant_id', 'uuid', null],
		['label', 'string', null],
		['entity_type', 'enum', ['customer']],
		['key', 'string', null],
		['type', 'enum', ['text', 'number', 'boolean', 'date', 'moment', 'option', 'options', 'warehouse']],
	],
	field_option: [
		['tenant_id', 'uuid', null],
		['label', 'string', null],
		['key', 'string', null],
		['position', 'integer', null],
	],
};
const NAMES = Object.keys(EXPECTED) as Array<keyof typeof EXPECTED>;

const rows = (fields: Record<string, { type?: string; choices?: readonly string[] }>): Row[] =>
	Object.entries(fields).map(([name, f]) => [name, f.type ?? 'string', f.choices ?? null]);

describe('each loader of a set adds the columns', () => {
	test.each(NAMES)('loadEntitiesFromYaml: %s', (name) => {
		const { successes } = loadEntitiesFromYaml(listEntityYamls(entitiesDir, []));
		expect(rows(successes.find((s) => s.definition.entity.name === name)!.definition.fields)).toEqual(EXPECTED[name]);
	});

	test.each(NAMES)('loadEntities: %s', (name) => {
		const { entities } = loadEntities(entitiesDir, { tablePrefix: '', nonEntityDirs: [] });
		const fields = entities.find((e) => e.name === name)!.fields;
		expect(rows(Object.fromEntries(fields))).toEqual(EXPECTED[name]);
	});

	test.each(NAMES)('loadEntityDefinitions: %s', (name) => {
		expect(rows(loadEntityDefinitions(entitiesDir, []).get(name)!.fields)).toEqual(EXPECTED[name]);
	});

	test.each(NAMES)('the hygen entity lookup: %s', (name) => {
		const lookup = createEntityLookup(entitiesDir, { tablePrefix: '' });
		const doc = [...lookup.definitions()].find((d: any) => d.entity.name === name) as any;
		expect(rows(doc.fields)).toEqual(EXPECTED[name]);
	});

	// The entity being rendered is read on its own by `prompt.js`: it is completed from the lookup's set.
	test.each(NAMES)('buildBackendLocals, for its own document: %s', (name) => {
		const definitions = exampleDefinitions();
		const own = definitions.find((d) => d.entity.name === name)!;
		const locals = buildBackendLocals(structuredClone(own), {
			...withEntities(),
			entityLookup: entityLookupFrom(definitions.map((d) => d.entity), { definitions }),
		});
		const columns = (locals.processedFields as Array<{ name: string; type: string; choices?: string[] }>).map(
			(f): Row => [f.name, f.type, f.choices ?? null],
		);
		expect(columns).toEqual(EXPECTED[name]);
	});
});
