/** `runtime/http/output.ts` (HTTP-1): a row leaves with its public columns, and each related row with its own. */
import { describe, expect, it } from 'bun:test';

import { publicPage, publicRow } from '../../../../runtime/http/output';
import { buildPage, resolveListQuery } from '../../../../runtime/http/pagination';

const TABLE = {
	contact: { columns: { id: true, name: true, bornOn: true }, relations: { account: 'account', notes: 'note' } },
	account: { columns: { id: true }, relations: { contacts: 'contact' } },
	note: { columns: { id: true, body: true }, relations: {} },
} as const;
const born = new Date('2000-01-01');
const ROW = {
	id: '1', name: 'Ann', bornOn: born, secret: 's',
	account: { id: 'a', secret: 's', contacts: [{ id: '2', secret: 's', account: null }] },
	notes: [{ id: 'n', body: 'hi', secret: 's' }],
	vault: { id: 'v' },
};

describe('a row as it may leave', () => {
	it('keeps the public columns at every depth, maps lists, keeps null, and drops a key the table does not name', () => {
		expect(publicRow(TABLE, 'contact', ROW)).toEqual({
			id: '1', name: 'Ann', bornOn: born,
			account: { id: 'a', contacts: [{ id: '2', account: null }] },
			notes: [{ id: 'n', body: 'hi' }],
		} as never);
	});

	it('takes a row that lacks columns and relations, a list of rows, null and undefined', () => {
		expect(publicRow(TABLE, 'contact', { id: '1' })).toEqual({ id: '1' } as never);
		expect(publicRow(TABLE, 'note', [{ id: 'n', secret: 's' }])).toEqual([{ id: 'n' }] as never);
		expect(publicRow(TABLE, 'note', null)).toBeNull();
		expect(publicRow(TABLE, 'note', undefined)).toBeUndefined();
	});

	it("does so for each row of a page, and leaves the page's own keys", () => {
		const page = buildPage([{ id: 'n', body: 'hi', secret: 's' }], 1, resolveListQuery({}));
		expect(publicPage(page, (items) => publicRow(TABLE, 'note', items))).toEqual({ ...page, items: [{ id: 'n', body: 'hi' }] } as never);
	});

	it('its type has no hidden column, at any depth', () => {
		const out = publicRow(TABLE, 'contact', ROW);
		const name: string = out.name;
		// @ts-expect-error `secret` is not public
		out.secret;
		// @ts-expect-error nor on a related row
		out.account.secret;
		// @ts-expect-error nor on a row in a list, two levels down
		out.account.contacts[0]!.secret;
		expect(name).toBe('Ann');
	});
});
