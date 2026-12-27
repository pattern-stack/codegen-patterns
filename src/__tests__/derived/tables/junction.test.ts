/**
 * `junctionTable` (SYNC-4): a junction's columns and its key, from the YAML. The template that prints the table states its
 * columns itself, so these render it and hold the two to each other, for every key that adds or takes away a column.
 */

import { afterAll, describe, expect, it } from 'bun:test';
import ejs from 'ejs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'yaml';

import junctionPrompt from '../../../../templates/junction/new/prompt.js';
import { junctionTable } from '../../../derived/tables/junction';
import { JunctionDefinitionSchema } from '../../../schema/junction-definition.schema';
import { REPO_ROOT } from '../_inputs';

const dir = mkdtempSync(join(tmpdir(), 'junction-table-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
for (const folder of ['entities', 'junctions']) mkdirSync(join(dir, folder));
for (const name of ['player', 'team']) {
	writeFileSync(join(dir, 'entities', `${name}.yaml`), yaml.stringify({ entity: { name, plural: `${name}s` }, fields: { name: { type: 'string' } } }));
}

/** The table the template prints: its SQL columns in order, and the SQL names its primary key lists. */
async function printed(doc: Record<string, unknown>) {
	writeFileSync(join(dir, 'junctions/player_team.yaml'), yaml.stringify(doc));
	const cwd = process.cwd();
	process.chdir(dir);
	const locals = await junctionPrompt.prompt({ args: { yaml: 'junctions/player_team.yaml' } }).finally(() => process.chdir(cwd));
	const template = readFileSync(join(REPO_ROOT, 'templates/junction/new/entity.ejs.t'), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');
	const table = ejs.render(template, locals).split('= pgTable(')[1]!;
	const columns = [...table.matchAll(/^ {4}(\w+): \w+\('(\w+)'/gm)].map(([, prop, name]) => ({ prop: prop!, name: name! }));
	const key = /primaryKey\(\{ columns: \[(.*?)\]/.exec(table)![1]!.split(', ').map((c) => c.split('.')[1]!);
	return { columns: columns.map((c) => c.name), primaryKey: key.map((prop) => columns.find((c) => c.prop === prop)!.name) };
}

const LINK = { pattern: 'Junction', between: ['player', 'team'] };
const ROLE = { type: 'enum', choices: ['captain', 'member'] };

describe('junctionTable', () => {
	const cases: Record<string, Record<string, unknown>> = {
		'every column a junction has by itself': LINK,
		'none of the ones a YAML can turn off': { ...LINK, is_primary: false, temporal: false, sourced: false, timestamps: false },
		'an identity role, part of the key, and a field': { ...LINK, fields: { role: ROLE, note: { type: 'string' }, shirt: { type: 'integer' } } },
		'a role without choices, a field like any other': { ...LINK, temporal: false, fields: { role: { type: 'string' } } },
	};
	for (const [what, doc] of Object.entries(cases)) {
		it(`is the table the template prints: ${what}`, async () => {
			const { columns, primaryKey } = junctionTable(JunctionDefinitionSchema.parse(doc));
			expect({ columns: columns.map((c) => c.name), primaryKey: [...primaryKey] }).toEqual(await printed(doc));
		});
	}

	it('starts with its key, the two ends in order', () => {
		const { columns, primaryKey } = junctionTable(JunctionDefinitionSchema.parse({ ...LINK, fields: { role: ROLE } }));
		expect(primaryKey).toEqual(['player_id', 'team_id', 'role']);
		expect(columns.slice(0, 4).map((c) => [c.name, c.origin])).toEqual([
			['player_id', 'end'],
			['team_id', 'end'],
			['role', 'role'],
			['is_primary', 'is_primary'],
		]);
	});
});
