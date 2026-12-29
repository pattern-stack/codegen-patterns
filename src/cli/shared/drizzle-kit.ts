/**
 * The project's own drizzle-kit: which config it reads, how it is run, and what a push with it asks and takes away. Every
 * caller goes through here (`src/cli/shared/project-database.ts`), so none of them pairs a kit with an ORM line it was not
 * built for.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { drizzleConfigFile } from './drizzle-config.js';

/**
 * How the schema is pushed, or `null` when the project has no drizzle-kit config.
 *
 * `bunx --no-install` runs the project's OWN drizzle-kit. A bare `bunx` fetches
 * `@latest` into a machine-global cache when the project has none, pairing a
 * kit with an ORM line it was never built for (#688).
 */
export function drizzlePushPlan(cwd: string): { configFile: string; command: string } | null {
	const configFile = drizzleConfigFile(cwd);
	return configFile === null ? null : { configFile, command: `bunx --no-install drizzle-kit push --config ${configFile}` };
}

/** The project's own drizzle-kit, before its command. */
export const DRIZZLE_KIT: readonly string[] = ['bunx', '--no-install', 'drizzle-kit'];

export interface KitAnswer {
	code: number;
	stdout: string;
	stderr: string;
	/** It was stopped, by the time limit or by somebody, and gave no exit code of its own: what it had started may go on. */
	stopped?: boolean;
}
export type KitRunner = (args: readonly string[]) => KitAnswer;

/** How long one run of drizzle-kit gets. */
const TIME_LIMIT_MINUTES = 5;

/**
 * Run a command with its output in files. drizzle-kit exits before a pipe is drained, so node and bun cut what it says at 64 KB
 * and still see exit 0: a plan of about 60 tables.
 */
export function kitRunner(command: readonly string[], { limitMs = TIME_LIMIT_MINUTES * 60_000, ...opts }: { cwd: string; env: NodeJS.ProcessEnv; limitMs?: number }): KitRunner {
	const [bin, ...base] = command as [string, ...string[]];
	return (args) => {
		const dir = fs.mkdtempSync(path.join(tmpdir(), 'codegen-drizzle-kit-'));
		const files = [path.join(dir, 'stdout'), path.join(dir, 'stderr')] as const;
		const [out, err] = files.map((file) => fs.openSync(file, 'w')) as [number, number];
		try {
			const r = spawnSync(bin, [...base, ...args], { ...opts, timeout: limitMs, stdio: ['ignore', out, err] });
			const [stdout, stderr] = files.map((file) => fs.readFileSync(file, 'utf8')) as [string, string];
			const failure = (r.error as NodeJS.ErrnoException | undefined)?.code;
			// One the time limit stopped didn't finish, whatever it exits with on the signal.
			const stopped = failure === 'ETIMEDOUT' || (r.status === null && failure !== 'ENOENT');
			return { code: stopped ? 1 : (r.status ?? 1), stdout, stderr: stderr || (r.error?.message ?? ''), ...(stopped ? { stopped } : {}) };
		} finally {
			for (const fd of [out, err]) fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};
}

/** The `CREATE` statements of the whole schema the config names, as drizzle-kit writes them. It asks no database. */
export function schemaStatements(run: KitRunner, configFile: string): string[] {
	const answer = run(['export', '--config', configFile, '--output', 'json']);
	const statements = parseKitJson(answer.stdout)?.statements;
	if (answer.code !== 0 || !Array.isArray(statements)) throw new Error(`drizzle-kit export didn't give the schema: ${inWords(answer)}`);
	return statements as unknown as string[];
}

// ---------------------------------------------------------------------------
// What it asks
// ---------------------------------------------------------------------------

/** One question drizzle-kit asks (`--output json`), and the shape of most answers (`--hints`), which have the `type` they answer with. */
interface KitQuestion {
	readonly type: string;
	readonly kind: string;
	readonly entity: readonly string[];
}
/** The answer that says which old thing the new one is. */
interface KitRename {
	readonly type: 'rename';
	readonly kind: string;
	readonly from: readonly string[];
	readonly to: readonly string[];
}
type KitHint = KitQuestion | KitRename;

/**
 * What drizzle-kit may be told "create" about without asking anybody: a constraint or an index has no data in it, so nothing
 * stored is lost when the old one is dropped and the new one made. The rows can still refuse the new one, and by then the old
 * one is gone: `pushDatabase` says what the database is then without. A column or a table renamed or made new is the
 * author's to say. One of these is a rename all the same: {@link renamedUniques}.
 */
const REMADE_FREELY: ReadonlySet<string> = new Set(['foreign key', 'unique', 'check', 'index', 'primary_key']);

/** Yes to a question: what looks renamed is new, and the data may go. */
const yes = ({ type, kind, entity }: KitQuestion): KitQuestion => ({ type: type === 'rename_or_create' ? 'create' : type, kind, entity });
/** The answers codegen gives. `null`: it is a person's. */
const freely = (q: KitQuestion): KitQuestion | null => (q.type === 'rename_or_create' && REMADE_FREELY.has(q.kind) ? yes(q) : null);

/** `notes.order_id`: a thing by its path, its schema only when that isn't `public`. */
const pathOf = (entity: ReadonlyArray<string | undefined>): string =>
	entity.filter((part, i) => part !== undefined && !(i === 0 && part === 'public' && entity.length > 1)).join('.');

const describeQuestion = (q: KitQuestion): string => {
	const what = pathOf(q.entity);
	return q.type === 'rename_or_create'
		? `is the ${q.kind} '${what}' new, or an old one renamed?`
		: `${q.type.replaceAll('_', ' ')}: the ${q.kind} '${what}'`;
};

const quoted = (name: string | undefined): string => `"${name?.replaceAll('"', '""') ?? '…'}"`;

/** The table of a thing on one, `[schema, table, name]`: with its schema when that isn't `public`, or it could be another table. */
const tableOf = (entity: readonly string[]): string =>
	(entity.length > 2 && entity.at(-3) !== 'public' ? `${quoted(entity.at(-3))}.` : '') + quoted(entity.at(-2));

/** How to rename a thing of a schema, `[schema, name]`. drizzle-kit takes one that moved to another schema for a renamed one too. */
const renameIn = (what: string, entity: readonly string[]): string => {
	const [schema, name] = [entity.at(-2), quoted(entity.at(-1))];
	return `ALTER ${what} … RENAME TO ${name}` + (schema === undefined || schema === 'public' ? '' : `, and if it was in another schema: ALTER ${what} … SET SCHEMA ${quoted(schema)}`);
};

/** The statement that renames each kind of thing drizzle-kit may take for a renamed one, by the kind it says. */
const RENAMES: Readonly<Record<string, (entity: readonly string[]) => string>> = {
	table: (entity) => renameIn('TABLE', entity),
	column: (entity) => `ALTER TABLE ${tableOf(entity)} RENAME COLUMN … TO ${quoted(entity.at(-1))}`,
	enum: (entity) => renameIn('TYPE', entity),
	view: (entity) => `${renameIn('VIEW', entity)} (ALTER MATERIALIZED VIEW for one of those)`,
	sequence: (entity) => renameIn('SEQUENCE', entity),
	schema: (entity) => `ALTER SCHEMA … RENAME TO ${quoted(entity.at(-1))}`,
	role: (entity) => `ALTER ROLE … RENAME TO ${quoted(entity.at(-1))}`,
	policy: (entity) => `ALTER POLICY … ON ${tableOf(entity)} RENAME TO ${quoted(entity.at(-1))}`,
};

/** For the terminal, where nobody gives {@link renamedUniques}'s answer. */
const ITS_UNIQUE = 'If you say there that a table or a column was renamed, say it of its unique too: a foreign key may need it.';

/** How to rename by hand whatever these questions may be about, a line each. Empty when none of them is about a rename. */
function byHand(questions: readonly KitQuestion[]): string {
	return questions
		.filter((q) => q.type === 'rename_or_create')
		.map(({ kind, entity }) => `\n  ${RENAMES[kind]?.(entity) ?? `the ${kind} '${pathOf(entity)}'`}`)
		.join('');
}

/** A unique constraint, as a plan writes it. */
interface KitUnique {
	readonly schema?: string;
	readonly table: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly nullsNotDistinct?: boolean;
}

/**
 * The uniques a plan drops only to make them again under another name: the same table, columns and rule for NULL. That is what a
 * table or a column renamed by hand leaves behind, since the name holds both. A foreign key that points at one keeps its own name,
 * so drizzle-kit leaves the key alone, and Postgres then refuses to drop what it needs. Renamed, nothing has to go.
 *
 * Only a unique, whose rule is all in the plan. A push doesn't notice another text under a CHECK's or an index's name, so one of
 * those that was renamed could keep its old rule, and nobody would hear of it.
 */
function renamedUniques(plan: readonly KitStatement[]): KitRename[] {
	const uniques = (type: string) => plan.filter((statement) => statement.type === type).map(({ unique }) => unique as KitUnique);
	const says = ({ schema, table, columns, nullsNotDistinct }: KitUnique) => JSON.stringify([schema ?? 'public', table, columns, nullsNotDistinct ?? false]);
	const at = ({ schema, table, name }: KitUnique) => [schema ?? 'public', table, name];
	const dropped = uniques('drop_unique');
	return uniques('add_unique').flatMap((made): KitRename[] => {
		const i = dropped.findIndex((old) => says(old) === says(made));
		return i < 0 ? [] : [{ type: 'rename', kind: 'unique', from: at(dropped.splice(i, 1)[0]!), to: at(made) }];
	});
}

// ---------------------------------------------------------------------------
// What it takes away
// ---------------------------------------------------------------------------

/** One statement of drizzle-kit's plan (`--explain --output json`): `{ type: 'drop_index', index: { schema, table, name } }`. */
type KitStatement = { readonly type: string } & Readonly<Record<string, unknown>>;

/** Something a push takes away. */
interface Drop {
	/** `index notes.notes_body_idx`. */
	readonly what: string;
	readonly name: string;
	/** What that means, when it can't be put back from the schema and it held data or guarded it: a push stops there. */
	readonly loss: string | null;
}

/** A thing in a plan by its path. SQLite's plan has no schemas, and calls a dropped table `tableName`. */
const nameOf = (thing: unknown): string => {
	const { schema, table, name, tableName } = (thing ?? {}) as Record<string, string | undefined>;
	return pathOf([schema, table, name ?? tableName]);
};
/** One end of a changed column, as the plan writes it. */
interface KitColumn {
	readonly identity?: unknown;
	readonly generated?: unknown;
}

/** A serial is an integer that a sequence fills, so its values are an integer's. */
const SERIALS: Readonly<Record<string, string>> = { smallserial: 'smallint', serial: 'integer', bigserial: 'bigint' };
/** Each holds every value of the ones before it. */
const INTEGERS: readonly string[] = ['smallint', 'integer', 'bigint'];
/** `varchar(50)` as `varchar` and `[50]`; `numeric(10,2)` as `numeric` and `[10, 2]`. */
function parsedType(type: string): { base: string; size: number[] } {
	const [, base = type, size] = /^([^(]+)\((\d+(?:,\s*\d+)*)\)$/.exec(type) ?? [];
	return { base, size: size === undefined ? [] : size.split(',').map(Number) };
}

/**
 * Whether every value of one type is also one of the other, so that a cast changes none. A short list, and everything that
 * isn't on it counts as a loss: drizzle-kit casts (`USING "title"::varchar(5)`), and Postgres shortens a text, rounds a number
 * and drops a time without a word.
 */
function holdsAll(from: string, to: string): boolean {
	const [was, is] = [parsedType(SERIALS[from] ?? from), parsedType(SERIALS[to] ?? to)];
	if (is.base === 'text') return true;
	if (INTEGERS.includes(was.base) && INTEGERS.includes(is.base)) return INTEGERS.indexOf(was.base) <= INTEGERS.indexOf(is.base);
	if (was.base !== is.base) return false;
	if (is.size.length === 0) return was.base === 'varchar' || was.base === 'numeric';
	if (was.size.length === 0) return false;
	const [size, scale] = [was, is].map((type) => type.size) as [number[], number[]];
	if (was.base === 'varchar') return scale[0]! >= size[0]!;
	// Digits before the point, and after it.
	return was.base === 'numeric' && scale[0]! - (scale[1] ?? 0) >= size[0]! - (size[1] ?? 0) && (scale[1] ?? 0) >= (size[1] ?? 0);
}

/** A column dropped and added under its own name because it becomes a generated one. What was generated before is generated again. */
function madeAgain(column: unknown, from: unknown): Drop {
	const name = nameOf(column);
	return { what: `the values of ${name}`, name, loss: from == null ? `the column '${name}' would be dropped and made again: the values in it go` : null };
}

/**
 * The statements that can lose something nobody can put back from the schema, by type: it held data, or it kept rows apart.
 * drizzle-kit asks about none of them. Every other statement takes away only what its `drop_` type says.
 */
const LOSSES: Readonly<Record<string, (statement: KitStatement) => Drop[]>> = {
	drop_sequence: ({ sequence }) => {
		const name = nameOf(sequence);
		return [{ what: `sequence ${name}`, name, loss: `the sequence '${name}' would be dropped, and its count with it` }];
	},
	drop_policy: ({ policy }) => {
		const name = nameOf(policy);
		return [{ what: `policy ${name}`, name, loss: `the policy '${name}' would be dropped: it says which rows of the table a role may read and write` }];
	},
	alter_rls: (statement) => {
		if (statement.isRlsEnabled !== false) return [];
		const name = nameOf(statement);
		return [{ what: `row security on ${name}`, name, loss: `row security on '${name}' would be turned off: every role that can read the table reads every row` }];
	},
	// A serial or identity column that becomes a plain one, or a serial one that becomes an identity: drizzle-kit drops its
	// sequence and starts the new one AT the highest `id`, whatever the column is called, so the next insert can collide.
	alter_column: ({ to, wasSerial, diff }) => {
		const name = nameOf(to);
		const changed = diff as { identity?: { from?: unknown }; default?: { to?: unknown }; type?: { from: string; to: string } };
		const plain = (to as KitColumn).identity == null;
		const then = plain ? 'stop numbering its rows' : "number its rows from the table's highest id again";
		return [
			...(wasSerial === true || (plain && changed.identity?.from != null)
				? [{ what: `the count of ${name}`, name, loss: `the column '${name}' would ${then}: its sequence would be dropped, and its count with it` }]
				: []),
			...(changed.type !== undefined && !holdsAll(changed.type.from, changed.type.to)
				? [
						{
							what: `the ${changed.type.from} values of ${name}`,
							name,
							loss: `the values of '${name}' would be cast from ${changed.type.from} to ${changed.type.to}, which can shorten or change them`,
						},
					]
				: []),
			...(changed.default !== undefined && changed.default.to == null ? [{ what: `default of ${name}`, name, loss: null }] : []),
		];
	},
	// Postgres's plan has the column at both ends (`diff`); SQLite's has it as it will be, and what changed (`diffGenerated`).
	recreate_column: ({ diff, diffGenerated, column }) => {
		if (diff === undefined) return [madeAgain(column, (diffGenerated as { from?: unknown } | undefined)?.from)];
		const { $left: from, $right: to } = diff as { $left?: KitColumn; $right: KitColumn };
		return [madeAgain(to, from?.generated)];
	},
	// SQLite makes the whole table again and copies its rows, all but the columns that become stored generated ones.
	recreate_table: ({ alteredColumnsBecameGenerated }) =>
		((alteredColumnsBecameGenerated ?? []) as Array<{ generated?: { from?: unknown } }>).map((column) => madeAgain(column, column.generated?.from)),
};

/** A constraint made by hand guards its rows too, but a schema can say it, so it is named and not stopped at: first in the list. */
const NAMED_FIRST: ReadonlySet<string> = new Set(['drop_check', 'drop_unique', 'drop_fk']);
const KIND_WORDS: Readonly<Record<string, string>> = { fk: 'foreign key', pk: 'primary key' };

/** What a plan takes away: whatever is in the database and not in the schema, and what {@link LOSSES} finds in a change. */
function dropsOf(plan: readonly KitStatement[]): Drop[] {
	const first = plan.filter((s) => NAMED_FIRST.has(s.type));
	return [...first, ...plan.filter((s) => !NAMED_FIRST.has(s.type))].flatMap((statement) => {
		const lost = LOSSES[statement.type];
		if (lost !== undefined) return lost(statement);
		if (!statement.type.startsWith('drop_')) return [];
		const kind = statement.type.slice('drop_'.length);
		const name = nameOf(statement[kind] ?? statement);
		return { what: `${KIND_WORDS[kind] ?? kind.replaceAll('_', ' ')} ${name}`, name, loss: null };
	});
}

const listed = (drops: readonly Drop[]): string => drops.map((drop) => drop.what).join(', ');

// ---------------------------------------------------------------------------
// The push
// ---------------------------------------------------------------------------

/** The flag that says yes to what a push stops at. */
export const ALLOW_LOSS_FLAG = '--allow-loss';

export interface PushResult {
	ok: boolean;
	/** What drizzle-kit said, both streams, when it failed; what only a person can say, when it stopped. */
	message: string;
	/** Whether it may have changed the database. drizzle-kit doesn't undo what it did before it failed. */
	touched: boolean;
	/** What it took away, or would have: `index notes.notes_body_idx`. */
	drops: readonly string[];
	/** drizzle-kit was stopped in the middle of the push, so it may still be at work. */
	stillRunning?: boolean;
}

type KitPlan = { statements: KitStatement[]; hints: readonly KitHint[] } | { questions: KitQuestion[] } | { failed: string };

const inWords = ({ stdout, stderr }: { stdout: string; stderr: string }): string =>
	[stdout, stderr].map((s) => stripVTControlCharacters(s).trim()).filter((s) => s !== '').join('\n') ||
	'drizzle-kit failed and said nothing. Is it installed in this project?';

const hintArgs = (hints: readonly KitHint[]): string[] => (hints.length > 0 ? ['--hints', JSON.stringify(hints)] : []);

/** What a push would do (`--explain` changes nothing), its questions answered by `answer`; or the ones it leaves open. */
function planOf(run: KitRunner, answer: (q: KitQuestion) => KitQuestion | null): KitPlan {
	let hints: KitHint[] = [];
	// Each round can only bring up questions the last round's answers led to, so this ends; the bound is for a kit that doesn't.
	for (let round = 0; ; round += 1) {
		const { code, stdout } = run(['--explain', '--output', 'json', ...hintArgs(hints)]);
		const said = parseKitJson(stdout);
		if (code === 0) {
			if (said?.status === 'no_changes') return { statements: [], hints };
			if (Array.isArray(said?.statements)) {
				// Which unique is an old one shows only in a plan that makes it new, so the plan is asked for again with the better answer.
				const renames = round < 10 ? renamedUniques(said.statements) : [];
				if (renames.length === 0) return { statements: said.statements, hints };
				const answered = new Set(renames.map(({ to }) => JSON.stringify(to)));
				hints = [...hints.filter((hint) => !('entity' in hint && hint.kind === 'unique' && answered.has(JSON.stringify(hint.entity)))), ...renames];
				continue;
			}
			// Never read as an empty plan: what it drops would then go without a word.
			return { failed: "couldn't read drizzle-kit's plan, so nothing was pushed: `drizzle-kit push --explain --output json` answered with neither statements nor no_changes" };
		}
		// In JSON mode a kit that can't connect, or can't read the schema, says nothing at all. Its words come from the text mode.
		if (said?.status !== 'missing_hints' || round === 10) return { failed: inWords(run(['--explain', ...hintArgs(hints)])) };
		const questions = said.unresolved ?? [];
		const answers = questions.map(answer);
		const open = questions.filter((_, i) => answers[i] === null);
		if (open.length > 0) return { questions: open };
		hints.push(...answers.filter((a) => a !== null));
	}
}

/**
 * drizzle-kit's open questions, under a list of losses that takes every answer to be "new": a table that was renamed keeps what
 * belongs to it, so the list is wrong for it, and only a person can say so.
 */
function alsoAsked(questions: readonly KitQuestion[], command: string): string {
	const renames = byHand(questions);
	return (
		`\n\ndrizzle-kit also has a question:\n${questions.map((q) => `  - ${describeQuestion(q)}`).join('\n')}` +
		(renames !== ''
			? `\nThe list above takes each of them to be new. If one was renamed, rename it yourself first, and what belongs to it stays:${renames}\n` +
				`Or answer in a terminal, which drops the rest of the list without a word and doesn't look at the rows: ${command}\n${ITS_UNIQUE}`
			: '')
	);
}

/**
 * Push the schema with the project's own drizzle-kit: its plan first, then the push. With no terminal drizzle-kit can't ask, so
 * it stops: exit 2, the question on stdout and nothing on stderr. Here:
 *
 * - a question about a constraint is answered: it is new ({@link REMADE_FREELY}), or an old unique under another name
 *   ({@link renamedUniques}); any other is handed back, with the commands that answer it;
 * - what drizzle-kit takes away without asking is named to `tell` before it goes, and at one of {@link LOSSES} nothing is pushed
 *   unless `allowLoss`. That comes before any question: the terminal that answers it would let them go without a word.
 *
 * `where` stands in front of a command to run: the database, when the shell doesn't name it.
 */
export function pushSchema(run: KitRunner, command: string, opts: { where?: string; tell?: (line: string) => void; allowLoss?: boolean } = {}): PushResult {
	const { where = '', tell = () => {}, allowLoss = false } = opts;
	const hidden = where.includes('***') ? '\n(*** stands for the password)' : '';
	const plan = planOf(run, freely);
	// The rest of what a push would do, when it can't be known before a person answers: as if every answer were yes.
	const whole = 'questions' in plan ? planOf(run, yes) : plan;
	const drops = 'statements' in whole ? dropsOf(whole.statements) : [];
	const stop = (message: string, touched = false): PushResult => ({ ok: false, message, touched, drops: drops.map((drop) => drop.what) });
	if ('failed' in plan) return stop(plan.failed);

	const losses = drops.filter((drop) => drop.loss !== null);
	if (losses.length > 0 && !allowLoss) {
		return stop(
			`Nothing was pushed. A push takes away what the schema doesn't have, and this can't be put back from it:\n${losses.map((drop) => `  - ${drop.loss}`).join('\n')}\n` +
				'To keep it, say so in the schema that drizzle.config.ts reads: a sequence with pgSequence, a policy with pgPolicy(…).link(table), a column as it was.\n' +
				`To lose it: ${where}codegen project database --push ${ALLOW_LOSS_FLAG}` +
				('questions' in plan ? alsoAsked(plan.questions, `${where}${command}`) : '') +
				hidden,
		);
	}
	if ('questions' in plan) {
		const asked = plan.questions.map((q) => pathOf(q.entity));
		const renames = byHand(plan.questions);
		const others = drops.filter((drop) => !asked.some((name) => drop.name === name || drop.name.startsWith(`${name}.`)));
		return stop(
			`Nothing was pushed. drizzle-kit needs an answer only you have:\n${plan.questions.map((q) => `  - ${describeQuestion(q)}`).join('\n')}\n` +
				('failed' in whole ? "What else that push would take away couldn't be read.\n" : others.length > 0 ? `Said yes to, that push also drops what the schema doesn't have: ${listed(others)}\n` : '') +
				(renames !== '' ? `If it was renamed, rename it yourself and push again, for that push looks at the rows first:${renames}\n` : '') +
				`To answer it in a terminal: ${where}${command}\nThat one doesn't look at the rows, and one that fails leaves the foreign keys dropped.${renames !== '' ? ` ${ITS_UNIQUE}` : ''}\nThen: ${where}codegen project database --apply${hidden}`,
		);
	}

	if (drops.length > 0) tell(`the push drops what the schema doesn't have: ${listed(drops)}`);
	const pushed = run(hintArgs(plan.hints));
	if (pushed.stopped) {
		return { ...stop(`${inWords(pushed)}\n\ndrizzle-kit was stopped before it was done (it gets ${TIME_LIMIT_MINUTES} minutes).`, true), stillRunning: true };
	}
	if (pushed.code !== 0) return stop(`${inWords(pushed)}\n\ndrizzle-kit doesn't undo what it did before it failed.`, true);
	return { ok: true, message: '', touched: true, drops: drops.map((drop) => drop.what) };
}

function parseKitJson(stdout: string): { status?: string; unresolved?: KitQuestion[]; statements?: KitStatement[] } | null {
	const line = stdout.split('\n').reverse().find((l) => l.trimStart().startsWith('{'));
	try {
		return line === undefined ? null : JSON.parse(line);
	} catch {
		return null;
	}
}
