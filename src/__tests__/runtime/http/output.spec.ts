/** `runtime/http/output.ts` (HTTP-1): a whole row leaves the server with the columns its output schema has. */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';

import { buildPage, resolveListQuery } from '../../../../runtime/http/pagination';
import { pickOutput, pickOutputPage } from '../../../../runtime/http/output';

const Schema = z.object({ id: z.string(), name: z.string(), note: z.string().nullable() }).meta({ example: {} });
const ROW = { id: '1', name: 'Ada', note: null, provider: 'crm', providerMetadata: { raw: 1 }, account: { id: 'a' }, fields: { x: 1 } };

describe('an answer made of a whole row', () => {
	it("holds the schema's columns, a null one too, and no other", () => {
		expect(pickOutput(Schema, ROW)).toEqual({ id: '1', name: 'Ada', note: null });
	});

	it('keeps the relations the request included, and a row that lacks one stays without it', () => {
		expect(pickOutput(Schema, ROW, { account: true })).toEqual({ id: '1', name: 'Ada', note: null, account: { id: 'a' } });
		expect(pickOutput(Schema, { id: '1', name: 'Ada', note: null }, { account: true })).toEqual({ id: '1', name: 'Ada', note: null });
		expect(pickOutput(Schema, ROW, undefined)).toEqual({ id: '1', name: 'Ada', note: null });
	});

	it("does so for each row of a page, and leaves the page's own keys", () => {
		const page = buildPage([ROW], 1, resolveListQuery({}));
		expect(pickOutputPage(Schema, page)).toEqual({ ...page, items: [{ id: '1', name: 'Ada', note: null }] } as never);
	});
});
