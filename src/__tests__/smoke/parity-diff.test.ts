/**
 * The Hono parity gate's comparison (H-1c, `test/smoke/_parity-diff.ts`): masking, the leaf diff, the document's
 * canonical form, and the known list held present and sole.
 */
import { describe, expect, it } from 'bun:test';
import {
	canonicalDocument,
	diffTranscripts,
	diffValues,
	holdToKnown,
	normalise,
	type Answer,
	type Transcript,
} from '../../../test/smoke/_parity-diff';

const json = (status: number, body: unknown): Answer => ({ status, contentType: 'application/json; charset=utf-8', cacheControl: 'no-store', body, location: null, setCookie: [] });
const ID_A = '0b6f1c52-4a3e-4c1a-9d8e-2f9c7a1b3e01';
const ID_B = '7d2e9a10-5b4c-4e2f-8a1d-6c3b9e0f2a17';

describe('normalise', () => {
	it('masks each uuid by first appearance, in ids and inside messages, and every toISOString timestamp', () => {
		const t: Transcript = [
			{ step: 'create', answer: json(201, { id: ID_A, createdAt: '2026-11-28T20:46:54.123Z' }) },
			{ step: 'find', answer: json(404, { message: `Account ${ID_B} not found`, again: ID_A }) },
		];
		expect(normalise(t).map((s) => s.answer.body)).toEqual([
			{ id: '<id:1>', createdAt: '<timestamp>' },
			{ message: 'Account <id:2> not found', again: '<id:1>' },
		]);
	});

	it("opens a page's cursor, so that the row it ends on is compared; one that can't be opened stays as it is", () => {
		const cursor = Buffer.from(JSON.stringify(['2026-11-28T20:46:54.123Z', ID_B])).toString('base64url');
		const t: Transcript = [{ step: 'list', answer: json(200, { items: [{ id: ID_A }, { id: ID_B }], nextCursor: cursor }) }];
		expect(normalise(t)[0]!.answer.body).toEqual({ items: [{ id: '<id:1>' }, { id: '<id:2>' }], nextCursor: ['<timestamp>', '<id:2>'] });
		for (const nextCursor of [null, 'no cursor']) {
			expect(normalise([{ step: 'list', answer: json(200, { nextCursor }) }])[0]!.answer.body).toEqual({ nextCursor });
		}
	});

	it('leaves any other spelling as it is, so the diff sees it: an upper-case id, an offset, no milliseconds', () => {
		const t: Transcript = [
			{ step: 's', answer: json(200, { id: ID_A.toUpperCase(), at: '2026-11-28T20:46:54+00:00', also: '2026-11-28T20:46:54Z' }) },
		];
		expect(normalise(t)[0]!.answer.body).toEqual({ id: ID_A.toUpperCase(), at: '2026-11-28T20:46:54+00:00', also: '2026-11-28T20:46:54Z' });
	});
});

describe('diffValues', () => {
	it('names each differing leaf; key order does not matter, array position does', () => {
		expect(diffValues('s › body', { a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toEqual([]);
		expect(diffValues('s › body', { a: 1, b: [1, 2] }, { a: 2, b: [2, 1], c: true })).toEqual([
			{ at: 's › body.a', nest: 1, hono: 2 },
			{ at: 's › body.b.0', nest: 1, hono: 2 },
			{ at: 's › body.b.1', nest: 2, hono: 1 },
			{ at: 's › body.c', nest: undefined, hono: true },
		]);
	});
});

describe('diffTranscripts', () => {
	it('compares status, content type, who may keep it and the masked body, step by step', () => {
		const nest: Transcript = [{ step: 'create', answer: json(201, { id: ID_A }) }];
		const hono: Transcript = [{ step: 'create', answer: { status: 200, contentType: 'application/json', cacheControl: null, body: { id: ID_B }, location: null, setCookie: [] } }];
		expect(diffTranscripts(nest, hono).map((d) => d.at)).toEqual(['create › status', 'create › content-type', 'create › cache-control']);
	});

	it('refuses two runs that answered different steps', () => {
		const nest: Transcript = [{ step: 'a', answer: json(200, null) }];
		expect(diffTranscripts(nest, [])[0]!.at).toBe('(the steps)');
	});
});

describe('a redirect and its cookie', () => {
	// What one run makes at random: a state and a key (32 bytes, base64url), and the hex that ends the cookie's name.
	const run = (letter: string, hex: string) => ({ state: letter.repeat(43), key: letter.toUpperCase().repeat(43), name: `__Host-oauth-connect-${hex.repeat(16)}` });
	type Run = ReturnType<typeof run>;
	const redirect = (location: string, setCookie: string[]): Answer => ({ status: 302, contentType: null, cacheControl: 'no-store', body: null, location, setCookie });
	const attributes = '; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure';
	/** A connect and its callback, whose answer removes the cookie. */
	const connect = ({ state, key, name }: Run, removed = name): Transcript => [
		{ step: 'connect', answer: redirect(`https://provider.example.test/authorize?state=${state}&x=1`, [`${name}=${key}${attributes}`]) },
		{ step: 'callback', answer: redirect('/settings', [`${removed}=${attributes.replace('600', '0')}`]) },
	];
	const nest = connect(run('a', '1'));
	const changed = (edit: (answer: Answer) => Partial<Answer>): string[] => {
		const [first, second] = connect(run('b', '2'));
		return diffTranscripts(nest, [{ step: first!.step, answer: { ...first!.answer, ...edit(first!.answer) } }, second!]).map((d) => d.at);
	};

	it('two runs whose random parts differ answer the same', () => {
		expect(diffTranscripts(nest, connect(run('b', '2')))).toEqual([]);
		expect(normalise(nest)[0]!.answer).toMatchObject({
			location: 'https://provider.example.test/authorize?state=<random:1>&x=1',
			setCookie: [`__Host-oauth-connect-<cookie:1>=<random:2>${attributes}`],
		});
	});

	it('a different location, a missing cookie, a lost HttpOnly and a cookie too many are each reported', () => {
		expect(changed((a) => ({ location: a.location!.replace('x=1', 'x=2') }))).toEqual(['connect › location']);
		expect(changed(() => ({ setCookie: [] }))).toContain('connect › set-cookie.0');
		expect(changed((a) => ({ setCookie: [a.setCookie[0]!.replace('; HttpOnly', '')] }))).toEqual(['connect › set-cookie.0']);
		expect(changed((a) => ({ setCookie: [...a.setCookie, 'session=1'] }))).toEqual(['connect › set-cookie.1']);
	});

	it('a removal that names another cookie than the connect gave is reported', () => {
		const other = `__Host-oauth-connect-${'3'.repeat(16)}`;
		expect(diffTranscripts(nest, connect(run('b', '2'), other)).map((d) => d.at)).toEqual(['callback › set-cookie.0']);
	});

	it('leaves a run of another length as it is, and a body is not masked', () => {
		const t: Transcript = [{ step: 's', answer: { ...redirect(`/a?q=${'c'.repeat(44)}`, []), body: { message: 'd'.repeat(43) } } }];
		expect(normalise(t)[0]!.answer).toMatchObject({ location: `/a?q=${'c'.repeat(44)}`, body: { message: 'd'.repeat(43) } });
	});
});

describe('canonicalDocument', () => {
	it("sorts each operation's parameters by in and name, and drops an empty list", () => {
		const doc = {
			openapi: '3.0.0',
			paths: {
				'/a': {
					get: { parameters: [{ in: 'query', name: 'page' }, { in: 'path', name: 'id' }, { in: 'query', name: 'include' }] },
					post: { parameters: [], summary: 's' },
				},
			},
		};
		expect(canonicalDocument(doc)).toEqual({
			openapi: '3.0.0',
			paths: {
				'/a': {
					get: { parameters: [{ in: 'path', name: 'id' }, { in: 'query', name: 'include' }, { in: 'query', name: 'page' }] },
					post: { summary: 's' },
				},
			},
		});
	});

	it('leaves a parameters that is not a list as it is, so the diff reports it', () => {
		const doc = (parameters: unknown) => ({ openapi: '3.0.0', paths: { '/a': { get: { parameters } } } });
		expect(diffValues('d', canonicalDocument(doc([])), canonicalDocument(doc({})))).toEqual([
			{ at: 'd.paths./a.get.parameters', nest: undefined, hono: {} },
		]);
		expect(canonicalDocument(doc(null))).toEqual(doc(null));
	});

	it('leaves any other body as it is', () => {
		expect(canonicalDocument({ items: [] })).toEqual({ items: [] });
	});
});

describe('holdToKnown', () => {
	const differences = [
		{ at: 'GET /ACCOUNTS › status', nest: 200, hono: 404 },
		{ at: 'GET /ACCOUNTS › body.items', nest: [], hono: undefined },
		{ at: 'create › status', nest: 201, hono: 200 },
	];

	it('a known entry names its path and every path under it, on a path boundary', () => {
		const result = holdToKnown(differences, [
			{ at: 'GET /ACCOUNTS › status', reason: 'r' },
			{ at: 'GET /ACCOUNTS › body', reason: 'r' },
		]);
		expect(result.unexpected.map((d) => d.at)).toEqual(['create › status']);
		expect(result.absent).toEqual([]);
		// `body` does not name `bodyless`.
		expect(holdToKnown([{ at: 's › bodyless', nest: 1, hono: 2 }], [{ at: 's › body', reason: 'r' }]).unexpected).toHaveLength(1);
	});

	it('an entry no difference matches is reported absent', () => {
		const result = holdToKnown([], [{ at: 'gone › status', reason: 'fixed' }]);
		expect(result.absent.map((k) => k.at)).toEqual(['gone › status']);
	});
});
