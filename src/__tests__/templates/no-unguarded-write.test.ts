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
		why: 'the sync delete: likewise',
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

function writesIn(file: string): Write[] {
	const source = readFileSync(join(REPO, file), 'utf8')
		.split('\n')
		.map((l) => (/^\s*(\*|\/\/|\/\*)/.test(l) ? '' : l))
		.join('\n');
	const guarded: Array<[number, number]> = [];
	for (const m of source.matchAll(/this\.changing\(/g)) guarded.push([m.index, closeParen(source, m.index + m[0].length - 1)]);
	return [...source.matchAll(/\.(insert|update|delete)\(this\.table(Ref)?\)/g)].map((m) => ({
		file,
		write: m[0],
		line: source.slice(0, m.index).split('\n').length,
		statement: source.slice(m.index, source.indexOf(';\n', m.index)),
		guarded: guarded.some(([from, to]) => m.index > from && m.index < to),
	}));
}

const writes = FILES.flatMap(writesIn);

describe('no write on a repository’s table outside `changing`', () => {
	it('finds the writes it is about', () => {
		expect(writes.filter((w) => w.file.endsWith('base-repository.ts') && w.guarded).map((w) => w.write)).toEqual([
			'.insert(this.tableRef)',
			'.update(this.tableRef)',
			'.update(this.tableRef)',
			// A hard delete's two forms: one statement, and the one that takes the base rows of its family children (FAM-1).
			'.delete(this.tableRef)',
			'.delete(this.tableRef)',
			// `writeUpsert`, which every upsert but a sync's goes through (UPSERT-1).
			'.insert(this.tableRef)',
		]);
		expect(writes.filter((w) => w.file.endsWith('.ejs.t') && w.guarded)).toHaveLength(1);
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
});
