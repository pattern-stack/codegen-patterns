/**
 * `junctionTable` (SYNC-4): a junction's columns and its key, from the YAML. The template that prints the table states its
 * columns itself, so these render it and hold the two to each other, for every key that adds or takes away a column:
 * the names, the order, the key, and what each column holds (kind, NULL or not, choices, array, time zone).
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

/** The kind a column builder of the printed table holds; an enum is `text` with its choices. */
const BUILDERS: Record<string, string> = {
	uuid: 'uuid',
	text: 'string',
	varchar: 'string',
	integer: 'integer',
	numeric: 'decimal',
	boolean: 'boolean',
	date: 'date',
	timestamp: 'instant',
	jsonb: 'json',
};

/** The table the template prints: each column as it is declared, and the SQL names its primary key lists. */
async function printed(doc: Record<string, unknown>, timezone: boolean) {
	writeFileSync(join(dir, 'junctions/player_team.yaml'), yaml.stringify(doc));
	writeFileSync(join(dir, 'codegen.config.yaml'), yaml.stringify({ behaviors: { timezone } }));
	const cwd = process.cwd();
	process.chdir(dir);
	const locals = await junctionPrompt.prompt({ args: { yaml: 'junctions/player_team.yaml' } }).finally(() => process.chdir(cwd));
	const template = readFileSync(join(REPO_ROOT, 'templates/junction/new/entity.ejs.t'), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');
	const text = ejs.render(template, locals);
	const table = text.split('= pgTable(')[1]!;
	const columns = [...table.matchAll(/^ {4}(\w+): (\w+)\('(\w+)'(.*),$/gm)].map(([, prop, builder, name, rest]) => {
		const list = /^, \{ enum: \[([^\]]*)\] \}/.exec(rest!)?.[1];
		const choices = list === undefined ? null : [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
		const kind = choices === null ? BUILDERS[builder!] : 'enum';
		if (kind === undefined) throw new Error(`the test reads no '${builder}' column`);
		return {
			prop: prop!,
			name: name!,
			kind,
			isArray: rest!.includes('.array()'),
			nullable: !rest!.includes('.notNull()'),
			choices,
			withTimezone: kind === 'instant' ? rest!.includes('withTimezone: true') : null,
		};
	});
	const key = /primaryKey\(\{ columns: \[(.*?)\]/.exec(table)![1]!.split(', ').map((c) => c.split('.')[1]!);
	// Text takes anything: each enum column's choices are held by a CHECK of its own, and no other column has one.
	const checked = columns.filter((c) => c.choices !== null).map((c) => `player_teams_${c.name}_in`);
	expect([...text.matchAll(/check\('(\w+_in)'/g)].map((m) => m[1]!)).toEqual(checked);
	return { columns: columns.map(({ prop: _, ...facts }) => facts), primaryKey: key.map((prop) => columns.find((c) => c.prop === prop)!.name) };
}

const LINK = { pattern: 'Junction', between: ['player', 'team'] };
const ROLE = { type: 'enum', choices: ['captain', 'member'] };

describe('junctionTable', () => {
	const cases: Record<string, Record<string, unknown>> = {
		'every column a junction has by itself': LINK,
		'none of the ones a YAML can turn off': { ...LINK, is_primary: false, temporal: false, sourced: false, timestamps: false },
		'an identity role, part of the key, and a field': { ...LINK, fields: { role: ROLE, note: { type: 'string' }, shirt: { type: 'integer' } } },
		'a role without choices, a field like any other': { ...LINK, temporal: false, fields: { role: { type: 'string' } } },
		'fields of every kind, required, defaulted and with a zone or without': {
			...LINK,
			fields: {
				joined_on: { type: 'date', required: true },
				seen_at: { type: 'datetime' },
				left_at: { type: 'datetime', timezone: false },
				fee: { type: 'decimal' },
				active: { type: 'boolean', default: true },
				extra: { type: 'json' },
				tags: { type: 'string_array' },
				code: { type: 'string', max_length: 8 },
				side: { type: 'enum', choices: ['home', 'away'], required: true },
				agent_id: { type: 'uuid' },
			},
		},
	};
	for (const [what, doc] of Object.entries(cases)) {
		for (const timezone of [true, false]) {
			it(`is the table the template prints: ${what} (behaviors.timezone ${timezone})`, async () => {
				const { columns, primaryKey } = junctionTable(JunctionDefinitionSchema.parse(doc));
				expect({
					columns: columns.map(({ origin: _, withTimezone, ...facts }) => ({ ...facts, withTimezone: withTimezone === 'project' ? timezone : withTimezone })),
					primaryKey: [...primaryKey],
				}).toEqual(await printed(doc, timezone));
			});
		}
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
