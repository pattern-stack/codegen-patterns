/**
 * `runtime/http/request.ts` (HTTP-1): a request holds only what its route takes, and the refusal says what that is.
 */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';

import { includeQuerySchema, isJsonBody, noQuerySchema, requestSchema } from '../../../../runtime/http/request';

/** Every problem a schema has with a value, in its words. */
const said = (schema: z.ZodType, value: unknown): string[] => schema.safeParse(value).error?.issues.map((i) => i.message) ?? [];

const create = requestSchema({ name: z.string(), kind: z.enum(['a', 'b']), size: z.number().optional() });

describe('a key the request does not take', () => {
	it('is refused by name, with the keys it takes', () => {
		expect(said(create, { name: 'x', kind: 'a', nmae: 1, id: 2 })).toEqual(["Unknown 'nmae', 'id'. This request takes name, kind, size."]);
		expect(create.safeParse({ name: 'x', kind: 'a', nmae: 1 }).error?.issues[0]).toMatchObject({ code: 'unrecognized_keys', path: [] });
	});

	it("names the keys of the schema that refuses, when one is made from another", () => {
		expect(said(create.omit({ kind: true }).partial(), { kind: 'a' })).toEqual(["Unknown 'kind'. This request takes name, size."]);
		expect(said(create.partial().extend({ id: z.guid() }).omit({ id: true }), { id: 'x' })).toEqual(["Unknown 'id'. This request takes name, kind, size."]);
		expect(said(create.partial().extend({ title: z.string() }).meta({ example: {} }), { title: 't', x: 1 })).toEqual(["Unknown 'x'. This request takes name, kind, size, title."]);
	});

	it('is refused when it is set to undefined too: the caller named it', () => {
		expect(said(create, { name: 'x', kind: 'a', nmae: undefined })).toHaveLength(1);
	});

	it("says where a list's filters go, and nothing of them when there are none", () => {
		expect(said(requestSchema({ page: z.string().optional() }, ['status', 'search']), { status: 'done' })).toEqual([
			"Unknown 'status'. This request takes page. Its filters are on its search: status, search.",
		]);
		expect(said(noQuerySchema, { page: '1' })).toEqual(["Unknown 'page'. This request takes no keys."]);
	});

	it("leaves every other mistake Zod's words", () => {
		expect(said(create, { name: 1, kind: 'a' })).toEqual(['Invalid input: expected string, received number']);
		expect(said(create, [])).toEqual(['Invalid input: expected object, received array']);
	});
});

describe('whether a body can be read', () => {
	it('one that says it is JSON can, with a charset or not', () => {
		for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON']) expect(isJsonBody(type, false)).toBe(true);
	});
	it('no other can: it was read as nothing asked', () => {
		for (const type of [undefined, '', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'application/vnd.x+json']) {
			expect(isJsonBody(type, false)).toBe(false);
		}
	});
	it('nothing sent is nothing asked, whatever the header says', () => {
		for (const type of [undefined, 'text/plain']) expect(isJsonBody(type, true)).toBe(true);
	});
});

describe("a find's query", () => {
	it('is an include, once: a repeated one is refused, never the first of them', () => {
		expect(includeQuerySchema.parse({ include: 'a' })).toEqual({ include: 'a' });
		expect(includeQuerySchema.safeParse({ include: ['a', 'b'] }).error?.issues[0]).toMatchObject({ path: ['include'] });
		expect(said(includeQuerySchema, { id: 'x' })).toEqual(["Unknown 'id'. This request takes include."]);
	});
});
