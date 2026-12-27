/**
 * How codegen pushes a schema (#688, DATABASE-1): which command it runs, and what it does with drizzle-kit's answers.
 *
 * The push shells a drizzle-kit, so a real one needs a live Postgres (`test/scaffold/tests/project-database.test.ts`).
 */

import { describe, it, expect } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushThenStart } from '../../cli/commands/dev';
import { drizzlePushPlan, kitRunner, pushSchema, type KitRunner } from '../../cli/shared/drizzle-kit';

describe('drizzlePushPlan', () => {
	it('plans nothing for a project with no drizzle config', () => {
		expect(drizzlePushPlan(mkdtempSync(join(tmpdir(), 'cgp-dev-')))).toBeNull();
	});

	it('uses the project\'s own drizzle-kit (`--no-install`), never a global @latest', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cgp-dev-'));
		writeFileSync(join(dir, 'drizzle.config.ts'), 'export default {};\n');
		const plan = drizzlePushPlan(dir);
		expect(plan?.configFile).toBe('drizzle.config.ts');
		expect(plan?.command).toBe('bunx --no-install drizzle-kit push --config drizzle.config.ts');
		expect(plan?.command).not.toMatch(/drizzle-kit@|@latest/);
	});

	it('accepts a .js config too', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cgp-dev-'));
		writeFileSync(join(dir, 'drizzle.config.js'), 'module.exports = {};\n');
		expect(drizzlePushPlan(dir)?.configFile).toBe('drizzle.config.js');
	});
});

describe('pushSchema: drizzle-kit with no terminal to ask in (DATABASE-1)', () => {
	const COMMAND = 'bunx --no-install drizzle-kit push --config drizzle.config.ts';
	/** A kit that answers each call with the next reply, and records what it was given. */
	function kit(...replies: Array<{ code: number; stdout?: string; stderr?: string }>) {
		const calls: string[][] = [];
		const run: KitRunner = (args) => {
			calls.push([...args]);
			const { code, stdout = '', stderr = '' } = replies[Math.min(calls.length, replies.length) - 1]!;
			return { code, stdout, stderr };
		};
		return { calls, run };
	}
	const asks = (...unresolved: Array<{ type: string; kind: string; entity: string[] }>) => ({ code: 2, stdout: JSON.stringify({ status: 'missing_hints', unresolved }) });
	const plan = (...statements: object[]) => ({ code: 0, stdout: JSON.stringify({ status: 'ok', dialect: 'postgresql', statements, hints: [] }) });
	const done = { code: 0, stdout: '[✓] Changes applied' };
	/** A column as a plan writes it. */
	const column = (name: string, over: object = {}) => ({ schema: 'public', table: 'orders', name, generated: null, identity: null, ...over });
	const newKey = { type: 'rename_or_create', kind: 'foreign key', entity: ['public', 'notes', 'notes_order_fk'] };

	it('a push that asks nothing: its plan, then the push', () => {
		const { calls, run } = kit(plan(), done);
		expect(pushSchema(run, COMMAND)).toEqual({ ok: true, message: '', touched: true, drops: [] });
		expect(calls).toEqual([['--explain', '--output', 'json'], []]);
	});

	it.each(['foreign key', 'unique', 'check', 'index', 'primary_key'])('a %s, as drizzle-kit calls it, is no question for a person', (kind) => {
		const { calls, run } = kit(asks({ type: 'rename_or_create', kind, entity: ['public', 'notes', 'x'] }), plan(), done);
		expect(pushSchema(run, COMMAND).ok).toBe(true);
		expect(JSON.parse(calls[1]!.at(-1)!)).toEqual([{ type: 'create', kind, entity: ['public', 'notes', 'x'] }]);
	});

	// What drizzle-kit prints (checked on 1.0.0-rc.5): its progress on stdout, and a refused statement on stderr, the reason
	// and then the whole SQL.
	const columns = Array.from({ length: 20 }, (_, i) => `\t"customer_field_number_${i}" varchar(255) NOT NULL`).join(',\n');
	const refused =
		'┌── \u001b[41m\u001b[1mquery error:\u001b[22m\u001b[49m \u001b[31mtype "order_state" does not exist\u001b[39m\n\n' +
		`CREATE TABLE "orders" (\n\t"id" uuid PRIMARY KEY,\n\t"state" "order_state",\n${columns}\n);\n\n└──`;
	const progress = '[.] Pulling schema from database...\n'.repeat(60);

	it('keeps the reason of a refused statement, however long the statement is', () => {
		const { ok, message } = pushSchema(kit(plan(), { code: 1, stdout: progress, stderr: refused }).run, COMMAND);
		expect(ok).toBe(false);
		expect(message).toContain('query error: type "order_state" does not exist');
		expect(message).toContain('"customer_field_number_19"');
	});

	it('a constraint whose name is new is made, not renamed: no person is asked, however many rounds it takes', () => {
		const unique = { type: 'rename_or_create', kind: 'unique', entity: ['public', 'orders', 'orders_id_tenant_id_uniq'] };
		const { calls, run } = kit(asks(newKey), asks(unique), plan(), done);
		expect(pushSchema(run, COMMAND).ok).toBe(true);
		const create = ({ kind, entity }: typeof newKey) => ({ type: 'create', kind, entity });
		expect(JSON.parse(calls[1]!.at(-1)!)).toEqual([create(newKey)]);
		expect(calls[3]).toEqual(['--hints', JSON.stringify([create(newKey), create(unique)])]);
	});

	it('a unique that only gets another name is renamed: a foreign key may still need it, and Postgres would refuse to drop it', () => {
		const question = (name: string) => ({ type: 'rename_or_create', kind: 'unique', entity: ['public', 'purchases', name] });
		const unique = (name: string, over: object = {}) => ({ schema: 'public', table: 'purchases', nameExplicit: true, name, columns: ['id', 'tenant_id'], nullsNotDistinct: false, ...over });
		const drop = (u: object) => ({ type: 'drop_unique', unique: u });
		const add = (u: object) => ({ type: 'add_unique', unique: u });
		const number = { columns: ['tenant_id', 'number'] };
		const { calls, run } = kit(
			asks(question('purchases_id_tenant_id_uniq'), question('purchases_tenant_id_number_uniq')),
			// The second says something else about NULL than the old one did, so it is a new rule.
			plan(
				drop(unique('orders_id_tenant_id_uniq')), drop(unique('orders_tenant_id_number_uniq', { ...number, nullsNotDistinct: true })),
				add(unique('purchases_id_tenant_id_uniq')), add(unique('purchases_tenant_id_number_uniq', number)),
			),
			plan({ type: 'rename_constraint', from: 'orders_id_tenant_id_uniq', to: 'purchases_id_tenant_id_uniq' }, drop(unique('orders_tenant_id_number_uniq', number))),
			done,
		);
		const told: string[] = [];
		expect(pushSchema(run, COMMAND, { tell: (line) => told.push(line) })).toMatchObject({ ok: true, drops: ['unique purchases.orders_tenant_id_number_uniq'] });
		expect(calls).toHaveLength(4);
		expect(JSON.parse(calls[3]!.at(-1)!)).toEqual([
			{ type: 'create', kind: 'unique', entity: ['public', 'purchases', 'purchases_tenant_id_number_uniq'] },
			{ type: 'rename', kind: 'unique', from: ['public', 'purchases', 'orders_id_tenant_id_uniq'], to: ['public', 'purchases', 'purchases_id_tenant_id_uniq'] },
		]);
		expect(told.join()).not.toContain('orders_id_tenant_id_uniq');
	});

	it.each([
		['another table', { table: 'orders' }],
		['other columns', { columns: ['id', 'customer_id'] }],
		['another rule for NULL', { nullsNotDistinct: true }],
	])('a unique over %s is a new one', (_, over) => {
		const unique = { schema: 'public', table: 'purchases', name: 'new', columns: ['id', 'tenant_id'], nullsNotDistinct: false };
		const { calls, run } = kit(plan({ type: 'drop_unique', unique: { ...unique, name: 'old', ...over } }, { type: 'add_unique', unique }), done);
		expect(pushSchema(run, COMMAND).ok).toBe(true);
		expect(calls).toEqual([['--explain', '--output', 'json'], []]);
	});

	it('a column that may be renamed, or data that would be lost, is a person\'s to answer: nothing is pushed', () => {
		const { calls, run } = kit(
			asks(
				newKey,
				{ type: 'rename_or_create', kind: 'column', entity: ['public', 'notes', 'heading'] },
				{ type: 'confirm_data_loss', kind: 'column', entity: ['public', 'notes', 'title'] },
				{ type: 'confirm_data_loss', kind: 'schema', entity: ['reports'] },
			),
		);
		const { ok, message, touched } = pushSchema(run, COMMAND);
		expect([ok, touched]).toEqual([false, false]);
		// Asked once more as if every answer were yes, to know what else goes; and never pushed.
		expect(calls.map((c) => c.includes('--explain'))).toEqual(calls.map(() => true));
		expect(message).toContain("is the column 'notes.heading' new, or an old one renamed?");
		expect(message).toContain("confirm data loss: the column 'notes.title'");
		expect(message).toContain("confirm data loss: the schema 'reports'");
		expect(message).not.toContain('notes_order_fk');
		// A rename done by hand comes back to the push that looks at the rows; the terminal's doesn't, and says so.
		expect(message.indexOf('rename it yourself')).toBeLessThan(message.indexOf(COMMAND));
		expect(message).toContain("That one doesn't look at the rows, and one that fails leaves the foreign keys dropped.");
		expect(message).toContain('If you say there that a table or a column was renamed, say it of its unique too');
		expect(message).toContain('codegen project database --apply');
	});

	it.each([
		['cut off', '{"status":"ok","dialect":"postgresql","statements":[{"type":"drop_sequence","sequence":{"schema":"pub'],
		['with neither statements nor no_changes', '{"status":"ok","dialect":"postgresql"}'],
		['empty', ''],
	])('a plan that can not be read is a stop, never an empty plan: %s', (_, stdout) => {
		const { calls, run } = kit({ code: 0, stdout }, done);
		expect(pushSchema(run, COMMAND)).toMatchObject({ ok: false, touched: false, message: expect.stringContaining("couldn't read drizzle-kit's plan, so nothing was pushed") });
		expect(calls).toHaveLength(1);
	});

	it('nothing to change is a plan', () => {
		expect(pushSchema(kit({ code: 0, stdout: '{"status":"no_changes","dialect":"postgresql"}' }, done).run, COMMAND).ok).toBe(true);
	});

	it('reads all of what a command says that exits before its pipe is drained, as drizzle-kit does', () => {
		const run = kitRunner(['node', '-e'], { cwd: tmpdir(), env: process.env });
		const { code, stdout, stderr } = run(["process.stdout.write('x'.repeat(2_000_000)); process.stderr.write('e'); process.exit(3)"]);
		expect([code, stdout.length, stderr]).toEqual([3, 2_000_000, 'e']);
		expect(kitRunner(['no-such-command'], { cwd: tmpdir(), env: process.env })([])).toMatchObject({ code: 1, stderr: expect.stringContaining('no-such-command') });
	});

	it('leaves none of its files behind', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cgp-kit-'));
		const { TMPDIR } = process.env;
		process.env.TMPDIR = dir;
		try {
			expect(kitRunner(['node', '-e'], { cwd: dir, env: process.env })(["require('fs').writeFileSync('seen', require('fs').readdirSync('.').join())"]).code).toBe(0);
			// While it ran they were there, so this looks in the right folder.
			expect(readFileSync(join(dir, 'seen'), 'utf8')).toContain('codegen-drizzle-kit-');
			expect(readdirSync(dir)).toEqual(['seen']);
		} finally {
			if (TMPDIR === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = TMPDIR;
		}
	});

	it.each([
		['table', ['public', 'purchases'], 'ALTER TABLE … RENAME TO "purchases"'],
		['column', ['public', 'notes', 'heading'], 'ALTER TABLE "notes" RENAME COLUMN … TO "heading"'],
		['enum', ['public', 'mood'], 'ALTER TYPE … RENAME TO "mood"'],
		['view', ['public', 'all_notes'], 'ALTER VIEW … RENAME TO "all_notes"'],
		['sequence', ['public', 'numbers'], 'ALTER SEQUENCE … RENAME TO "numbers"'],
		['schema', ['reports'], 'ALTER SCHEMA … RENAME TO "reports"'],
		['policy', ['public', 'notes', 'own'], 'ALTER POLICY … ON "notes" RENAME TO "own"'],
		['privilege', ['public', 'notes'], "the privilege 'notes'"],
		// Outside public the schema is named: `notes` alone could be another table.
		['column', ['crm', 'notes', 'heading'], 'ALTER TABLE "crm"."notes" RENAME COLUMN … TO "heading"'],
		['policy', ['crm', 'notes', 'own'], 'ALTER POLICY … ON "crm"."notes" RENAME TO "own"'],
		['table', ['crm', 'odd "name"'], 'ALTER TABLE … RENAME TO "odd ""name""", and if it was in another schema: ALTER TABLE … SET SCHEMA "crm"'],
	])('a %s that was renamed is renamed by hand with the statement for one', (kind, entity, statement) => {
		const { message } = pushSchema(kit(asks({ type: 'rename_or_create', kind, entity }), plan()).run, COMMAND);
		expect(message).toContain(`that push looks at the rows first:\n  ${statement}`);
	});

	it('what a push drops without asking is said before it goes', () => {
		const told: string[] = [];
		const { calls, run } = kit(
			plan(
				{ type: 'drop_view', view: { schema: 'public', name: 'all_notes' } },
				{ type: 'alter_column', diff: { default: { from: "'x'", to: null } }, to: column('note'), wasSerial: false },
				{ type: 'drop_index', index: { schema: 'public', table: 'notes', name: 'notes_body_idx' } },
				{ type: 'drop_fk', fk: { schema: 'other', table: 'things', name: 'things_fk' } },
				{ type: 'add_pk', pk: { schema: 'public', table: 'notes', name: 'notes_pkey' } },
			),
			done,
		);
		expect(pushSchema(run, COMMAND, { tell: (line) => told.push(`${calls.length}: ${line}`) }).ok).toBe(true);
		expect(told).toEqual([
			"1: the push drops what the schema doesn't have: foreign key other.things.things_fk, view all_notes, default of orders.note, index notes.notes_body_idx",
		]);
	});

	// The shapes are drizzle-kit 1.0.0-rc.4's own.
	const LOST = [
		['a sequence', { type: 'drop_sequence', sequence: { schema: 'public', name: 'numbers' } }, 'sequence numbers', "the sequence 'numbers' would be dropped, and its count with it"],
		['a policy', { type: 'drop_policy', policy: { schema: 'public', table: 'orders', name: 'own' } }, 'policy orders.own', "the policy 'orders.own' would be dropped"],
		['row security', { type: 'alter_rls', schema: 'public', name: 'orders', isRlsEnabled: false }, 'row security on orders', "row security on 'orders' would be turned off: every role that can read the table reads every row"],
		['a serial column made plain', { type: 'alter_column', diff: { type: { from: 'serial', to: 'integer' } }, to: column('nr'), wasSerial: true }, 'the count of orders.nr', "'orders.nr' would stop numbering its rows"],
		['an identity column made plain', { type: 'alter_column', diff: { identity: { from: { name: 's' }, to: null } }, to: column('nr'), wasSerial: false }, 'the count of orders.nr', "'orders.nr' would stop numbering its rows"],
		['a serial column made an identity', { type: 'alter_column', diff: { identity: { from: null, to: { name: 's' } } }, to: column('nr', { identity: { name: 's' } }), wasSerial: true }, 'the count of orders.nr', "'orders.nr' would number its rows from the table's highest id again"],
		['a text made shorter', { type: 'alter_column', diff: { type: { from: 'text', to: 'varchar(5)' } }, to: column('title'), wasSerial: false }, 'the text values of orders.title', "the values of 'orders.title' would be cast from text to varchar(5), which can shorten or change them"],
		['a SQLite column made generated', { type: 'recreate_column', diffGenerated: { from: null, to: { as: 'x', type: 'virtual' } }, column: { table: 'orders', name: 'slug' } }, 'the values of orders.slug', "'orders.slug' would be dropped and made again: the values in it go"],
		['a SQLite column made a stored generated one', { type: 'recreate_table', to: {}, from: {}, alteredColumnsBecameGenerated: [{ table: 'orders', name: 'slug', generated: { from: null, to: { type: 'stored' } } }] }, 'the values of orders.slug', "'orders.slug' would be dropped and made again: the values in it go"],
		['a column made generated', { type: 'recreate_column', diff: { $left: column('slug'), $right: column('slug', { generated: { as: 'x' } }) } }, 'the values of orders.slug', "'orders.slug' would be dropped and made again: the values in it go"],
	] as const;

	it.each(LOST)('%s can not be put back from the schema, and drizzle-kit does not ask: nothing is pushed without the flag', (_, statement, what, loss) => {
		const stopped = kit(plan(statement), done);
		const { ok, touched, message, drops } = pushSchema(stopped.run, COMMAND, { where: 'DATABASE_URL=x ' });
		expect([ok, touched, stopped.calls.length]).toEqual([false, false, 1]);
		expect(message).toContain(loss);
		expect(message).toContain('DATABASE_URL=x codegen project database --push --allow-loss');
		expect(drops).toEqual([what]);

		const told: string[] = [];
		const allowed = kit(plan(statement), done);
		expect(pushSchema(allowed.run, COMMAND, { allowLoss: true, tell: (line) => told.push(line) })).toMatchObject({ ok: true, drops: [what] });
		expect(told[0]).toEndWith(what);
	});

	it.each([
		['row security turned on', { type: 'alter_rls', schema: 'public', name: 'orders', isRlsEnabled: true }],
		['an identity column with another step', { type: 'alter_column', diff: { identity: { from: { increment: '1' }, to: { increment: '2' } } }, to: column('nr', { identity: { name: 's' } }), wasSerial: false }],
		['a default the schema changes', { type: 'alter_column', diff: { default: { from: '1', to: '2' } }, to: column('nr'), wasSerial: false }],
		['a SQLite table made again', { type: 'recreate_table', to: {}, from: {}, alteredColumnsBecameGenerated: [] }],
		['a policy made again as the schema says it', { type: 'recreate_policy', policy: { schema: 'public', table: 'orders', name: 'own' } }],
	])('%s loses nothing', (_, statement) => {
		expect(pushSchema(kit(plan(statement), done).run, COMMAND)).toMatchObject({ ok: true, drops: [] });
	});

	// As drizzle-kit writes a type, from a plan over a real Postgres.
	it.each([
		['varchar(10)', 'varchar(50)', true], ['varchar(50)', 'varchar(10)', false], ['varchar(10)', 'varchar', true], ['varchar', 'varchar(9)', false],
		['varchar(10)', 'text', true], ['uuid', 'text', true], ['text', 'varchar(5)', false], ['text', 'uuid', false],
		['smallint', 'integer', true], ['integer', 'bigint', true], ['bigint', 'integer', false], ['serial', 'bigint', true], ['integer', 'bigserial', true],
		['numeric(10,4)', 'numeric(12,4)', true], ['numeric(10,4)', 'numeric', true], ['numeric(10,4)', 'numeric(10,0)', false], ['numeric(10,4)', 'numeric(10,6)', false], ['numeric', 'numeric(12,4)', false],
		['integer', 'numeric', false], ['timestamp', 'date', false], ['timestamp', 'timestamp(0)', false], ['timestamp', 'timestamp with time zone', false], ['mood', 'other', false],
	])('a type change from %s to %s: every value stays one: %p', (from, to, holds) => {
		const { ok, drops } = pushSchema(kit(plan({ type: 'alter_column', diff: { type: { from, to } }, to: column('x'), wasSerial: false }), done).run, COMMAND);
		expect([ok, drops]).toEqual(holds ? [true, []] : [false, [`the ${from} values of orders.x`]]);
	});

	it('a table SQLite drops has its name', () => {
		expect(pushSchema(kit(plan({ type: 'drop_table', tableName: 'memos' }), done).run, COMMAND).drops).toEqual(['table memos']);
	});

	it('a table that may be renamed is asked about in the same stop: its policy is not lost then', () => {
		const question = { type: 'rename_or_create', kind: 'table', entity: ['public', 'purchases'] };
		const { message } = pushSchema(kit(asks(question), asks(question), plan({ type: 'drop_table', table: { schema: 'public', name: 'orders' } }, LOST[1][1])).run, COMMAND, { where: 'DATABASE_URL=x ' });
		expect(message).toContain("the policy 'orders.own' would be dropped");
		expect(message).toContain("is the table 'purchases' new, or an old one renamed?");
		expect(message).toContain('If one was renamed, rename it yourself first, and what belongs to it stays:\n  ALTER TABLE … RENAME TO "purchases"\n');
		expect(message).toContain(`DATABASE_URL=x ${COMMAND}`);
	});

	it('what else goes is said before a question is: the terminal that answers it would not say', () => {
		const question = { type: 'confirm_data_loss', kind: 'table', entity: ['public', 'memos'] };
		const { calls, run } = kit(asks(question), asks(question), plan({ type: 'drop_table', table: { schema: 'public', name: 'memos' } }, LOST[1][1]));
		const { message } = pushSchema(run, COMMAND);
		expect(calls[2]).toEqual(['--explain', '--output', 'json', '--hints', JSON.stringify([question])]);
		expect(message.indexOf("the policy 'orders.own' would be dropped")).toBeLessThan(message.indexOf("confirm data loss: the table 'memos'"));
		// Nothing here can be a rename, so no terminal is advised: it would drop the policy without a word.
		expect(message).not.toContain('terminal');

		const allowed = pushSchema(kit(asks(question), asks(question), plan({ type: 'drop_table', table: { schema: 'public', name: 'memos' } }, LOST[1][1])).run, COMMAND, { allowLoss: true });
		expect(allowed.ok).toBe(false);
		expect(allowed.message).toContain("confirm data loss: the table 'memos'");
		// The question's own table is not named twice.
		expect(allowed.message).toContain("that push also drops what the schema doesn't have: policy orders.own\n");
	});

	it('a question whose rest can not be read says so', () => {
		const { message } = pushSchema(kit(asks({ type: 'rename_or_create', kind: 'table', entity: ['public', 'memos'] }), { code: 0, stdout: '{"status":' }).run, COMMAND);
		expect(message).toContain("What else that push would take away couldn't be read.");
	});

	it('a kit that fails without a word in JSON mode is asked again in words, and both streams are shown', () => {
		const { calls, run } = kit({ code: 1 }, { code: 1, stdout: 'Pulling schema…', stderr: '\u001b[31mconnect ECONNREFUSED\u001b[0m' });
		expect(pushSchema(run, COMMAND)).toEqual({ ok: false, message: 'Pulling schema…\nconnect ECONNREFUSED', touched: false, drops: [] });
		expect(calls[1]).toEqual(['--explain']);
	});

	it('a push that was stopped was not refused: it may still be running', () => {
		const answers = [{ code: 0, stdout: '{"status":"no_changes"}', stderr: '' }, { code: 1, stdout: '', stderr: '', stopped: true }];
		const result = pushSchema(() => answers.shift()!, COMMAND);
		expect(result).toMatchObject({ ok: false, touched: true, stillRunning: true });
		expect(result.message).toContain('drizzle-kit was stopped before it was done (it gets 5 minutes).');
		expect(result.message).not.toContain('before it failed');

		// The runner tells the two apart, and a command that was never there from both.
		const kit = kitRunner(['node', '-e'], { cwd: tmpdir(), env: process.env });
		expect(kit(["process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 10_000)"]).stopped).toBe(true);
		expect(kit(['process.exit(1)']).stopped).toBeUndefined();
		expect(kitRunner(['no-such-command'], { cwd: tmpdir(), env: process.env })([]).stopped).toBeUndefined();
	});

	it('one that exits 0 when the time limit stops it did not push', () => {
		const run = kitRunner(['node', '-e'], { cwd: tmpdir(), env: process.env, limitMs: 1500 });
		const answer = run(["process.on('SIGTERM', () => process.exit(0)); console.log('Pulling schema'); setTimeout(() => {}, 20_000)"]);
		expect(answer).toMatchObject({ code: 1, stopped: true, stdout: 'Pulling schema\n' });
	}, 15_000);

	it('a refused statement keeps its reason, however long the statement is', () => {
		// What drizzle-kit prints: its progress on stdout, and on stderr the reason and then the whole SQL.
		const columns = Array.from({ length: 20 }, (_, i) => `\t"customer_field_number_${i}" varchar(255) NOT NULL`).join(',\n');
		const stderr = `query error: type "order_state" does not exist\n\nCREATE TABLE "orders" (\n${columns}\n);`;
		const stdout = '[.] Pulling schema from database...\n'.repeat(60);
		const { message } = pushSchema(kit(plan(), { code: 1, stdout, stderr }).run, COMMAND);
		expect(message).toContain('type "order_state" does not exist');
		expect(message).toContain('"customer_field_number_19"');
	});

	it('a push that fails after its plan may have changed the database', () => {
		expect(pushSchema(kit(plan(), { code: 1, stderr: 'violates foreign key' }).run, COMMAND)).toEqual({
			ok: false, message: "violates foreign key\n\ndrizzle-kit doesn't undo what it did before it failed.", touched: true, drops: [],
		});
	});

	it('a caller that chose the database names it in front of both commands', () => {
		const where = "DATABASE_URL='postgres://a:***@h:1/d' ";
		const { message } = pushSchema(kit(asks({ type: 'rename_or_create', kind: 'table', entity: ['public', 'memos'] })).run, COMMAND, { where });
		expect(message).toContain(`${where}${COMMAND}`);
		expect(message).toContain(`${where}codegen project database --apply\n(*** stands for the password)`);
	});

	it('a kit that is not there', () => {
		expect(pushSchema(kit({ code: 1 }).run, COMMAND).message).toContain('Is it installed in this project?');
	});
});

describe('codegen dev up: the push, then the app', () => {
	const run = async (problem: string | null | undefined, noApp = false) => {
		const did: string[] = [];
		const push = problem === undefined ? null : async () => (did.push('push'), problem);
		const ok = await pushThenStart(push, noApp ? null : () => void did.push('start'));
		return { ok, did };
	};

	it('an app is never started after a push that failed', async () => {
		expect(await run('ECONNREFUSED')).toEqual({ ok: false, did: ['push'] });
	});

	it('it is after one that worked, and in a project with nothing to push', async () => {
		expect(await run(null)).toEqual({ ok: true, did: ['push', 'start'] });
		expect(await run(undefined)).toEqual({ ok: true, did: ['start'] });
		expect(await run(null, true)).toEqual({ ok: true, did: ['push'] });
	});
});
