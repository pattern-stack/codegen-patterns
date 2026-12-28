/**
 * Frontend emitter — REST api client tests (ADR-038, FE-2).
 *
 * Covers request.ts baseURL variants + auth on/off + empty answers, per-entity
 * routes/verbs (clean → PUT, backend → PATCH), the plain entity-type
 * import, and the index barrel.
 */

import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { buildServerFile } from '../../../emitters/frontend/emit-server';
import { buildSessionFile } from '../../../emitters/frontend/emit-session';
import { SUCCESS_STATUS } from '../../../../runtime/commands';
import { answer } from '../../../../runtime/http/hono';
import { validationErrorBody } from '../../../../runtime/validation-error';
import {
	buildApiIndexFile,
	buildClientFile,
	buildEntityApiFile,
} from '../../../emitters/frontend/emit-api';
import { ctx, entry } from './_helpers';

describe('server.ts', () => {
	it('starts at `apiUrl`, or at the API_BASE_URL of `apiBaseUrlImport`', () => {
		const out = buildServerFile(ctx([], { apiUrl: '/api' }));
		expect(out).toContain("const BASE_URL = '/api';");
		expect(out).not.toContain('API_BASE_URL');
		const imported = buildServerFile(ctx([], { apiBaseUrlImport: '@/config' }));
		expect(imported).toContain("import { API_BASE_URL } from '@/config';");
		expect(imported).toContain('const BASE_URL = API_BASE_URL;');
	});

	it('sends the sign-in of the auth function, and none without one', () => {
		const out = buildServerFile(ctx([], { authFunction: 'getAuthorizationHeader', authImport: '@/auth' }));
		expect(out).toContain("import { getAuthorizationHeader } from '@/auth';");
		expect(out).toContain('Authorization: getAuthorizationHeader()');
		expect(buildServerFile(ctx([], { authFunction: null }))).not.toContain('Authorization');
	});
});

describe('emit-api — request.ts', () => {
	it('sends every request where `server.ts` says, with the headers it says', () => {
		const out = buildClientFile(ctx([]));
		expect(out).toContain('const { url, headers } = toServer(path);');
		expect(out).toContain("headers: { 'Content-Type': 'application/json', ...headers },");
		expect(out).not.toMatch(/Authorization|BASE_URL|inWorkspace/);
	});

	it('returns undefined for an answer with no body', () => {
		const out = buildClientFile(ctx([]));
		// A delete answers with no body, whatever its status: `res.json()` on it throws after the row is gone.
		expect(out).toContain("if (text === '') return undefined as T;");
		expect(out).toContain('reviveDates(answer, dates);');
		expect(out).not.toContain('res.json()');
	});

	it('a refusal says why: each issue with its place, else the sentence of the refusal, else what was asked and the status', async () => {
		const refuses = async (body: string, status = 400) => {
			const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${buildSessionFile()}${buildServerFile(ctx([], { apiUrl: 'http://app', authFunction: null }))}${buildClientFile(ctx([]))}`.replace(/^import .*$/gm, ''));
			const { request, RequestProblem } = new Function('fetch', `${code.replace(/^export /gm, '').replace(/^\{[^}]*\};?$/gm, '')}\nreturn { request, RequestProblem };`)(
				async () => new Response(body, { status, statusText: 'Bad Request' }),
			) as { request(method: string, path: string, body: unknown): Promise<unknown>; RequestProblem: new () => Error };
			const problem = await request('POST', '/receipts', {}).then(() => null, (error: unknown) => error);
			expect(problem).toBeInstanceOf(RequestProblem);
			const { name, message, request: asked, status: got, code: own, fields, issues } = problem as Error & Record<'request' | 'status' | 'code' | 'fields' | 'issues', unknown>;
			expect([name, asked, got]).toEqual(['RequestProblem', 'POST /receipts', status]);
			return { message, code: own, fields, issues };
		};
		const issues = [
			{ path: 'lines.0.amount', code: 'custom', message: 'expected a number, as 12.50' },
			{ path: '', code: 'unrecognized_keys', message: "Unknown 'nope'." },
		];
		expect(await refuses(JSON.stringify(validationErrorBody(issues.map((issue) => ({ ...issue, path: issue.path === '' ? [] : issue.path.split('.') })))))).toEqual({ message: "lines.0.amount: expected a number, as 12.50; Unknown 'nope'.", code: null, fields: [], issues });
		const taken = { statusCode: 409, error: 'Conflict', code: 'unique_violation', fields: 'title,listId', constraint: 'x', message: 'title, listId: taken' };
		expect(await refuses(JSON.stringify(taken), 409)).toEqual({ message: 'title, listId: taken', code: 'unique_violation', fields: ['title', 'listId'], issues: [] });
		for (const body of ['<h1>502</h1>', '', 'null', '"no"', '[]', '{"message":["a"],"issues":"b","fields":["c"]}']) {
			expect(await refuses(body)).toEqual({ message: 'POST /receipts → 400 Bad Request', code: null, fields: [], issues: [] });
		}
	});

	it("a delete resolves: the status the route sends has no body to parse (HTTP-1)", async () => {
		const server = new Hono();
		server.delete('/deals/:id', (c) => answer(c, { ok: true, result: undefined }, SUCCESS_STATUS.DELETE));
		const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${buildSessionFile()}${buildServerFile(ctx([], { apiUrl: 'http://app', authFunction: null }))}${buildClientFile(ctx([]))}`.replace(/^import .*$/gm, ''));
		const fetchFromServer = (url: string, init: RequestInit) => server.request(url, init);
		const { request } = new Function('fetch', `${code.replace(/^export /gm, '').replace(/^\{[^}]*\};?$/gm, '')}\nreturn { request };`)(fetchFromServer) as {
			request: (method: string, path: string) => Promise<unknown>;
		};
		expect(await request('DELETE', '/deals/1')).toBeUndefined();
	});

	it('starts with the house banner', () => {
		const out = buildClientFile(ctx([]));
		expect(out.startsWith('// @generated by @pattern-stack/codegen')).toBe(true);
	});

	it('emits the Page<T> envelope + ListQuery contract', () => {
		const out = buildClientFile(ctx([]));
		expect(out).toContain('export interface Page<T> {');
		expect(out).toContain('nextCursor: string | null;');
		expect(out).toContain('export interface ListQuery {');
		expect(out).toContain("sort_order?: 'asc' | 'desc';");
		// The backend refuses a key it does not take (HTTP-1), so a filter must not compile.
		expect(out).toContain('include?: string;');
		expect(out).not.toContain('[key: string]');
		expect(out).toContain('export const MAX_PAGE_SIZE = 200;');
	});

	it('emits the toListQueryString helper that skips nullish values', () => {
		const out = buildClientFile(ctx([]));
		expect(out).toContain('export function toListQueryString(query?: ListQuery): string {');
		expect(out).toContain('if (value === undefined || value === null) continue;');
		expect(out).toContain("return qs ? `?${qs}` : '';");
	});
});

describe('emit-api — <entity>.ts routes + verbs', () => {
	it('emits paginated list/get/create/update/delete against the plural routes', () => {
		const out = buildEntityApiFile(entry('contact', 'contacts'), ctx([]));
		// pagination-by-default: list returns Page<T>, threads ListQuery into the qs.
		expect(out).toContain(
			'list: (query?: RuntimeListQuery): Promise<RuntimePage<Contact>> =>',
		);
		expect(out).toContain(
			"request<RuntimePage<Contact>>('GET', `/contacts${toListQueryString(query)}`)",
		);
		expect(out).toContain("request<Contact>('GET', `/contacts/${id}`)");
		expect(out).toContain("request<Contact>('POST', '/contacts', data)");
		expect(out).toContain("request<void>('DELETE', `/contacts/${id}`)");
	});

	it('emits a listAll() full-fetch escape hatch (LANDMINE 1) returning a flat array', () => {
		const out = buildEntityApiFile(entry('contact', 'contacts'), ctx([]));
		expect(out).toContain(
			"listAll: async (query?: globalThis.Omit<RuntimeListQuery, 'page' | 'pageSize' | 'cursor'>): Promise<Contact[]> =>",
		);
		// Pages through the envelope until exhausted.
		expect(out).toContain('pageCount = result.pageCount;');
		expect(out).toContain('} while (page <= pageCount);');
	});

	it('imports the Page/ListQuery contract + qs helper from the client', () => {
		const out = buildEntityApiFile(entry('contact', 'contacts'), ctx([]));
		expect(out).toContain(
			"import { MAX_PAGE_SIZE, type ListQuery as RuntimeListQuery, type Page as RuntimePage, request, toListQueryString } from '../request';",
		);
	});

	it('update is PATCH — the backend controller verb', () => {
		const out = buildEntityApiFile(entry('contact', 'contacts'), ctx([]));
		expect(out).toContain("request<Contact>('PATCH', `/contacts/${id}`, data)");
		expect(out).not.toContain("'PUT'");
	});

	it('imports the plain entity type (not <Class>Entity) from rows/', () => {
		const out = buildEntityApiFile(
			entry('deal_state', 'deal_states'),
			ctx([]),
		);
		expect(out).toContain("import type { DealState } from '../rows/deal-state';");
		expect(out).not.toContain('DealStateEntity');
		expect(out).toContain('export const dealStateApi = {');
	});

	it('attributes the per-entity file to its source YAML in the banner', () => {
		const out = buildEntityApiFile(entry('contact', 'contacts'), ctx([]));
		expect(out).toContain('from entities/contact.yaml');
	});
});

describe('emit-api — index barrel', () => {
	it('re-exports the client and each entity api, sorted', () => {
		const out = buildApiIndexFile(ctx([entry('zeta', 'zetas'), entry('alpha', 'alphas')]));
		const clientIdx = out.indexOf("export * from '../request';");
		const alphaIdx = out.indexOf("export * from './alpha';");
		const zetaIdx = out.indexOf("export * from './zeta';");
		expect(clientIdx).toBeGreaterThan(-1);
		expect(alphaIdx).toBeGreaterThan(clientIdx);
		expect(zetaIdx).toBeGreaterThan(alphaIdx);
	});
});
