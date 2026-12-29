/**
 * A declared query keeps its order (#903). `queries: - by: [account_id]` and a `belongs_to` account are one
 * `findByAccountId`, printed by the reference, so the query's `order:` goes with it, and what can't go is refused.
 */
import { describe, expect, it } from 'bun:test';

import type { EntityDefinitionInput } from '../../derived/api/entity';
import { finderIssues } from '../../derived/api/entity';
import { deriveSet } from './_inputs';
import { renderAllBackendFiles } from './_render';

const account: EntityDefinitionInput = { entity: { name: 'account', plural: 'accounts' }, fields: { name: { type: 'string', required: true } } };

function note(queries: EntityDefinitionInput['queries']): EntityDefinitionInput {
	return {
		entity: { name: 'note', plural: 'notes' },
		fields: { title: { type: 'string', required: true } },
		behaviors: ['timestamps'],
		relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
		queries,
	};
}

const set = (queries: EntityDefinitionInput['queries']) => ({ entities: [note(queries), account], junctions: [] });

const fkFinder = (queries: EntityDefinitionInput['queries']) =>
	deriveSet(set(queries))
		.get('note')!
		.repository.methods.find((m) => m.kind === 'fk_finder')!;

/** The generated repository of `note`. */
const repositoryText = (queries: EntityDefinitionInput['queries']) =>
	[...renderAllBackendFiles(set(queries), ['note']).entries()].find(([file]) => file.endsWith('note.repository.ts'))![1];

/** What the reference's finder passes as `orderBy`. */
function orderBy(queries: EntityDefinitionInput['queries']): string {
	const repository = repositoryText(queries);
	const finder = repository.slice(repository.indexOf('async findByAccountId'));
	return /orderBy: (.*),\n\s+limit: opts\?\.limit,/.exec(finder)![1]!;
}

describe("the reference's finder carries the order of the query it takes the name of", () => {
	it('the derivation puts it on the finder, and names the query it shadows', () => {
		const method = fkFinder([{ by: ['account_id'], order: 'created_at desc' }]);
		expect(method.order).toEqual({ column: 'created_at', direction: 'desc' });
		expect(method.origin).toMatchObject({ shadows: [{ path: ['queries', 0] }] });
	});

	it('has none with no query, or with a query that says none', () => {
		expect(fkFinder([]).order).toBeUndefined();
		expect(fkFinder([{ by: ['account_id'], limit: true }]).order).toBeUndefined();
	});

	it('prints it, with `id` after it to settle ties, and no second `id` when the column is `id`', () => {
		expect(orderBy([{ by: ['account_id'], order: 'created_at desc' }])).toBe("{ createdAt: 'desc', id: 'asc' }");
		expect(orderBy([{ by: ['account_id'], order: 'title' }])).toBe("{ title: 'asc', id: 'asc' }");
		expect(orderBy([{ by: ['account_id'], order: 'id desc' }])).toBe("{ id: 'desc' }");
		expect(orderBy([])).toBe("opts?.limit === undefined ? undefined : { id: 'asc' }");
	});
});

describe("a query's own finder prints the derivation's order", () => {
	it('a plain one, by property name', () => {
		expect(repositoryText([{ by: ['title'], order: 'created_at desc' }])).toContain("orderBy: { createdAt: 'desc' },");
	});

	it('a `select:` one, ascending where no direction is written', () => {
		expect(repositoryText([{ by: ['title'], select: ['title'], order: 'updated_at' }])).toContain(".orderBy(asc(this.table['updatedAt']));");
	});
});

describe('what no finder can carry is refused', () => {
	const oneName = (paths: string) =>
		`'note': ${paths} are each 'findByAccountId', and an entity has one finder of a name. Keep one of them, with what you want on it:`;
	const two = oneName("'queries[0]' and 'queries[1]'");
	const CASES: Record<string, { queries: NonNullable<EntityDefinitionInput['queries']>; said: string[] }> = {
		'two orders': {
			queries: [
				{ by: ['account_id'], order: 'created_at desc' },
				{ by: ['account_id'], order: 'title asc' },
			],
			said: ['queries[0]: { by: [account_id], order: created_at desc }', 'queries[1]: { by: [account_id], order: title asc }'],
		},
		'an order and none': {
			queries: [{ by: ['account_id'] }, { by: ['account_id'], order: 'title asc' }],
			said: ['queries[0]: { by: [account_id] }', 'queries[1]: { by: [account_id], order: title asc }'],
		},
		'an order, and a `unique:` query of the name': {
			queries: [
				{ by: ['account_id'], order: 'created_at desc' },
				{ by: ['account_id'], unique: true },
			],
			said: ['queries[0]: { by: [account_id], order: created_at desc }', 'queries[1]: { by: [account_id], unique: true }'],
		},
		'an order, and a `via:` query of the name': {
			queries: [
				{ by: ['account_id'], order: 'created_at desc' },
				{ by: ['account_id'], via: 'account_note_link' },
			],
			said: ['queries[0]: { by: [account_id], order: created_at desc }', 'queries[1]: { by: [account_id], via: account_note_link }'],
		},
	};
	for (const [name, { queries, said }] of Object.entries(CASES)) {
		it(name, () => {
			expect(finderIssues(note(queries))).toEqual([{ message: two, instead: said }]);
		});
	}

	it('three of a name are said once', () => {
		const query = { by: ['account_id'] };
		expect(finderIssues(note([query, query, query])).map((i) => i.message)).toEqual([oneName("'queries[0]', 'queries[1]' and 'queries[2]'")]);
	});

	/** A `by:` query of each form; the first takes the name of the reference's finder. */
	const FORMS = {
		"over a reference's key": { by: ['account_id'] },
		plain: { by: ['title'] },
		'`select:`': { by: ['title'], select: ['title'] },
		'`via:`': { by: ['title'], via: 'account_note_link' },
	};

	for (const [form, query] of Object.entries(FORMS)) {
		for (const order of ['created_at dsc', 'created_at DESC', 'created_at desc nulls last', 'created_at, title', 'created_at,title desc', 'created_at, desc', 'note.created_at desc', ' ']) {
			it(`an order that is not a column and a direction, ${form}: '${order}'`, () => {
				expect(finderIssues(note([{ ...query, order }]))).toEqual([
					{ message: `'note': 'queries[0].order' is '${order}': write one column, then 'asc', 'desc' or nothing.`, instead: [] },
				]);
			});
		}

		it(`an order that is, ${form}`, () => {
			for (const order of ['created_at', 'created_at asc', 'created_at desc', ' created_at   desc ']) {
				expect(finderIssues(note([{ ...query, order }]))).toEqual([]);
			}
		});
	}

	for (const [form, query] of Object.entries({ plain: FORMS.plain, '`select:`': FORMS['`select:`'] })) {
		it(`an order on a \`unique:\` finder, ${form}, whatever it says`, () => {
			for (const order of ['created_at desc', 'created_at dsc']) {
				expect(finderIssues(note([{ ...query, unique: true, order }]))).toEqual([
					{ message: `'note': 'queries[0].order' is '${order}', and a 'unique:' finder gives one row: leave out 'order:'.`, instead: [] },
				]);
			}
		});
	}

	it('nothing is lost by a lone query, a `select:` beside a plain one, or a `unique:` one alone', () => {
		for (const queries of [
			[{ by: ['account_id'], order: 'created_at desc', limit: true }],
			[{ by: ['account_id'], order: 'title' }, { by: ['account_id'], select: ['title'] }],
			[{ by: ['account_id'], unique: true }],
			[{ by: ['title'], order: 'title asc' }, { name: 'search', filters: ['title'] }],
		]) {
			expect(finderIssues(note(queries))).toEqual([]);
		}
	});
});
