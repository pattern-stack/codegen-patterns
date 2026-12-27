/** A misspelt column beside a right one in a `checks:` rule is a warning from the real `entity validate`, never an error. */
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'check-words-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

/** Who may use the two: without it `entity validate` has an error of its own to say (ACCESS-2c-1). */
const ACCESS = `access:\n  roles:\n    member:\n      about: Does everything.\n      grants:\n${['owner', 'note'].map((name) => `        - { entity: ${name}, actions: [read, create, update, delete] }\n`).join('')}`;

/** What `entity validate --json` warns of, on a table of columns of every origin, for these rules. */
function warnings(rules: string[], { columns = '' }: { columns?: string } = {}, ...flags: string[]) {
	fs.mkdirSync(path.join(temp, 'entities'), { recursive: true });
	fs.writeFileSync(path.join(temp, 'codegen.config.yaml'), `runtime: package\ntables: { prefix: app_ }\n${ACCESS}`);
	fs.writeFileSync(path.join(temp, 'entities/owner.yaml'), 'entity:\n  name: owner\n  plural: owners\nfields:\n  title: { type: string }\n');
	fs.writeFileSync(
		path.join(temp, 'entities/note.yaml'),
		'entity:\n  name: note\n  plural: notes\nbehaviors: [timestamps, soft_delete]\nfields:\n  size: { type: integer }\n  label: { type: string }\n  owner_id: { type: uuid, foreign_key: app_owners.id }\n' +
			columns +
			'relationships:\n  owner: { type: belongs_to, target: owner, foreign_key: owner_id }\n' +
			`checks:\n${rules.map((sql, i) => `  - { name: notes_rule_${i}, sql: ${JSON.stringify(sql)} }\n`).join('')}`,
	);
	grantEverything(temp);
	const { status, stdout } = spawnSync('bun', [CLI, 'entity', 'validate', '--json', ...flags], { cwd: temp, encoding: 'utf8' });
	const payload = JSON.parse(stdout) as { valid: boolean; errors: unknown[]; warnings: { entity: string; message: string }[] };
	expect(payload.errors).toEqual([]);
	return { status, messages: payload.warnings.map((w) => w.message).filter((m) => m.startsWith('check ')) };
}

test('a word one or two letters from a column is said, with the column', () => {
	expect(warnings(['size > 0 and sise < 5', "size > 0 or Lable = 'x'"])).toEqual({
		status: 0,
		messages: [
			"check 'notes_rule_0': 'sise' is no column of 'app_notes'. Did you mean 'size'?",
			"check 'notes_rule_1': 'Lable' is no column of 'app_notes'. Did you mean 'label'?",
		],
	});
}, 30_000);

test("SQL's own word beside a column that looks like it is not said", () => {
	const columns = ['weeks', 'day', 'locale', 'key', 'used', 'one', 'quarters', 'total'].map((name) => `  ${name}: { type: integer }\n`).join('');
	const rules = [
		'weeks > 0 and extract(week from created_at) < 53',
		'day > 0 and extract( doy from created_at) < 367 and extract(foo from created_at) < 1',
		"locale > 0 and created_at at local is not null",
		'key > 0 and total is json with unique keys',
		'used > 0 and user is not null',
		'one > 0 and total is not null or none',
	];
	expect(warnings(rules, { columns })).toEqual({ status: 0, messages: [] });
	expect(warnings(rules, { columns }, '--strict').status).toBe(0);
	// A column's plural is no word of SQL's, so it is a slip, beside the column too.
	expect(warnings(['total > 0 and totals < 5'], { columns }).messages).toEqual(["check 'notes_rule_0': 'totals' is no column of 'app_notes'. Did you mean 'total'?"]);
}, 30_000);

test('nothing else is: keywords, functions, types, quoted text, words near no column', () => {
	const rules = [
		"label in ('sise', 'it''s sise') and size is not null",
		'"sise" is null or size > 0',
		'sise(size) > 0 and size::sise > 0 and cast(size as sise) > 0',
		"case when size > 0 then true else label similar to 'a' end",
		"extract(year from created_at) > 2000 and created_at < date '2030-01-01' and deleted_at is distinct from updated_at",
		'owner_id is not null and SIZE between 1 and 5 and id is not null',
		'size > 0 and faraway < 5',
	];
	expect(warnings(rules)).toEqual({ status: 0, messages: [] });
}, 30_000);
