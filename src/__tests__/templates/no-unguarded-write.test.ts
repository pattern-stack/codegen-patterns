/**
 * VERSION-1 — guard: every INSERT / UPDATE / DELETE a repository makes on its own table goes through
 * `BaseRepository.changing`, the one place a write to a frozen version is refused.
 *
 * It scans the shipped base classes and the generated repository's template, and lists every write on `this.table` /
 * `this.tableRef`. One outside a `this.changing(…)` call is either a mistake or one of the EXCEPTIONS below, each with
 * the reason it can't reach a frozen row. The list is held present AND sole: a new unguarded write fails, and so does an
 * exception whose write is gone.
 *
 * What this shows is that a write goes through the method, not that the method refuses it: that is
 * `test/scaffold/tests/versions.test.ts`, on Postgres.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '../../..');
const FILES = [
	...readdirSync(join(REPO, 'runtime/base-classes'))
		.filter((f) => f.endsWith('.ts'))
		.map((f) => `runtime/base-classes/${f}`),
	'templates/entity/new/backend/repository.ejs.t',
];

const EXCEPTIONS: ReadonlyArray<{ file: string; write: string; near: string; why: string }> = [
	{
		file: 'runtime/base-classes/integrated-entity-repository.ts',
		write: '.insert(this.tableRef)',
		near: 'this.setOrNoOp(set)',
		why: 'the sync upsert: an entity with external ids is refused in a version tree (validate-versions.ts)',
	},
	{
		file: 'runtime/base-classes/integrated-entity-repository.ts',
		write: '.update(this.tableRef)',
		near: "id: this.col('id')",
		why: 'the sync delete, marking a row or taking its identity off: likewise',
	},
	{
		file: 'runtime/base-classes/base-repository.ts',
		write: '.delete(this.tableRef)',
		near: '.where(where).returning()',
		why: '`hardDelete`: `delete` calls it inside `changing`, and the sync on an entity in no version tree (SYNC-DELETE-1)',
	},
	{
		file: 'runtime/base-classes/base-repository.ts',
		write: '.delete(this.tableRef)',
		near: "eq(this.col('id'), row.id)",
		why: '`hardDelete` with the base rows of family children: likewise',
	},
	{
		file: 'runtime/base-classes/base-repository.ts',
		write: '.insert(this.tableRef)',
		near: 'onConflictDoUpdate',
		why: '`upsertOf` builds the statement of an upsert, which `writeUpsert` alone runs, inside `changing` (held below)',
	},
	{
		file: 'runtime/base-classes/junction-integration-repository.ts',
		write: '.insert(this.tableRef)',
		near: 'onConflictDoUpdate',
		why: 'a link: a junction with an end in a version tree is refused',
	},
	{
		file: 'runtime/base-classes/junction-integration-repository.ts',
		write: '.delete(this.tableRef)',
		near: 'returning',
		why: 'a link: likewise',
	},
	{
		file: 'templates/entity/new/backend/repository.ejs.t',
		write: '.insert(this.table)',
		near: '.returning()',
		why: "a family child's row, right after its base row's guarded create in the same transaction",
	},
	{
		file: 'templates/entity/new/backend/repository.ejs.t',
		write: '.insert(this.table)',
		near: "target: this.col('id')",
		why: "a family child's row, right after its base row's guarded upsert in the same transaction",
	},
];

/** The index just past the `)` that closes the `(` at `open`. */
function closeParen(source: string, open: number): number {
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === '(') depth++;
		else if (source[i] === ')' && --depth === 0) return i + 1;
	}
	return source.length;
}

interface Write {
	file: string;
	write: string;
	line: number;
	/** The statement's own text, to its end. */
	statement: string;
	guarded: boolean;
}

/** A file without its comment lines, and where each of its `this.changing(…)` calls begins and ends. */
function scan(file: string): { source: string; guarded: Array<[number, number]> } {
	const source = readFileSync(join(REPO, file), 'utf8')
		.split('\n')
		.map((l) => (/^\s*(\*|\/\/|\/\*)/.test(l) ? '' : l))
		.join('\n');
	const guarded: Array<[number, number]> = [];
	for (const m of source.matchAll(/this\.changing\(/g)) guarded.push([m.index, closeParen(source, m.index + m[0].length - 1)]);
	return { source, guarded };
}

function writesIn(file: string): Write[] {
	const { source, guarded } = scan(file);
	return [...source.matchAll(/\.(insert|update|delete)\(this\.table(Ref)?\)/g)].map((m) => ({
		file,
		write: m[0],
		line: source.slice(0, m.index).split('\n').length,
		statement: source.slice(m.index, source.indexOf(';\n', m.index)),
		guarded: guarded.some(([from, to]) => m.index > from && m.index < to),
	}));
}

const writes = FILES.flatMap(writesIn);

/** The row locks a file takes: `.for('update')`, `.for(strength)`. */
function locksIn(file: string): { file: string; at: string; guarded: boolean }[] {
	const { source, guarded } = scan(file);
	return [...source.matchAll(/(?<!Symbol)\.for\(/g)].map((m) => ({
		file,
		at: `${file}:${source.slice(0, m.index).split('\n').length}`,
		guarded: guarded.some(([from, to]) => m.index > from && m.index < to),
	}));
}

/** `locks` counts a file's locks outside a `this.changing(…)` call. */
const LOCK_EXCEPTIONS: ReadonlyArray<{ file: string; locks: number; why: string }> = [
	{
		file: 'runtime/base-classes/base-repository.ts',
		locks: 2,
		why: 'the owners of the rows a create numbers, locked by what `changing` runs before its write (after the version, before any row), and `hardDelete`, which `delete` calls inside it and the sync on an entity in no version tree',
	},
	{
		file: 'runtime/base-classes/inheritance.ts',
		locks: 3,
		why: '`baseRowsUnder`, the walk of a hard delete, which `BaseRepository.delete` calls inside `changing`',
	},
	{
		file: 'runtime/base-classes/versions.ts',
		locks: 4,
		why: 'what `changing` asks (two), and an operation’s own locks: the owner, then the version',
	},
];

describe('no write on a repository’s table outside `changing`', () => {
	it('finds the writes it is about', () => {
		expect(writes.filter((w) => w.file.endsWith('base-repository.ts') && w.guarded).map((w) => w.write)).toEqual([
			'.insert(this.tableRef)',
			'.update(this.tableRef)',
			'.update(this.tableRef)',
			// `restore` (LAYER-3).
			'.update(this.tableRef)',
		]);
		expect(writes.filter((w) => w.file.endsWith('.ejs.t') && w.guarded)).toHaveLength(1);
	});

	it('runs an upsert`s statement once, inside `changing`', () => {
		// Every upsert but a sync's (UPSERT-1). The other call of `upsertOf` asks how many values it binds, and runs nothing.
		const { source, guarded } = scan('runtime/base-classes/base-repository.ts');
		const runs = [...source.matchAll(/await this\.upsertOf\(/g)].map((m) => guarded.some(([from, to]) => m.index > from && m.index < to));
		expect(runs).toEqual([true]);
		expect([...source.matchAll(/this\.upsertOf\((?:[^;]*?)\)\.toSQL\(\)/g)]).toHaveLength(1);
		expect([...source.matchAll(/this\.upsertOf\(/g)]).toHaveLength(2);
	});

	it('every other one is a named exception, and every exception is there', () => {
		const unguarded = writes.filter((w) => !w.guarded);
		const unnamed = unguarded.filter((w) => !EXCEPTIONS.some((e) => e.file === w.file && e.write === w.write && w.statement.includes(e.near)));
		expect(unnamed.map((w) => `${w.file}:${w.line} ${w.write}`)).toEqual([]);
		for (const e of EXCEPTIONS) {
			const found = unguarded.filter((w) => e.file === w.file && e.write === w.write && w.statement.includes(e.near));
			expect(found, `${e.file} ${e.write} near ${e.near}`).toHaveLength(1);
		}
	});

	it('no row is locked before its version: every row lock is taken inside `changing` too, or is a named exception (LAYER-3)', () => {
		const locks = FILES.flatMap(locksIn);
		// `findForWrite`, and a family child's locked pair.
		expect(locks.filter((lock) => lock.guarded)).toHaveLength(2);
		const named = (file: string) => LOCK_EXCEPTIONS.find((e) => e.file === file);
		expect(locks.filter((lock) => !lock.guarded && !named(lock.file)).map((lock) => lock.at)).toEqual([]);
		for (const e of LOCK_EXCEPTIONS) expect(locks.filter((lock) => lock.file === e.file && !lock.guarded), e.why).toHaveLength(e.locks);
	});
});
