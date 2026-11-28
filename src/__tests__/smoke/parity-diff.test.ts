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

const json = (status: number, body: unknown): Answer => ({ status, contentType: 'application/json; charset=utf-8', body });
const ID_A = '0b6f1c52-4a3e-4c1a-9d8e-2f9c7a1b3e01';
const ID_B = '7d2e9a10-5b4c-4e2f-8a1d-6c3b9e0f2a17';

describe('normalise', () => {
	it('masks each uuid by first appearance, in ids and inside messages, and every toISOString timestamp', () => {
		const t: Transcript = [
			{ step: 'create', answer: json(201, { id: ID_A, createdAt: '2026-11-28T20:46:54.123Z' }) },
			{ step: 'find', answer: json(404, { message: `Account not found: ${ID_B}`, again: ID_A }) },
		];
		expect(normalise(t).map((s) => s.answer.body)).toEqual([
			{ id: '<id:1>', createdAt: '<timestamp>' },
			{ message: 'Account not found: <id:2>', again: '<id:1>' },
		]);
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
	it('compares status, content type and the masked body, step by step', () => {
		const nest: Transcript = [{ step: 'create', answer: json(201, { id: ID_A }) }];
		const hono: Transcript = [{ step: 'create', answer: { status: 200, contentType: 'application/json', body: { id: ID_B } } }];
		expect(diffTranscripts(nest, hono).map((d) => d.at)).toEqual(['create › status', 'create › content-type']);
	});

	it('refuses two runs that answered different steps', () => {
		const nest: Transcript = [{ step: 'a', answer: json(200, null) }];
		expect(diffTranscripts(nest, [])[0]!.at).toBe('(the steps)');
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
