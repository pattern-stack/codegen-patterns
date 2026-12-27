/**
 * Frontend emitter — collection emission tests (ADR-038, FE-2).
 *
 * String-level (pure builders, no fs). Includes the 3 cases ported from the
 * deleted backend/frontend-sync-mode.test.ts (electric default, api mode,
 * API_BASE_URL variant), plus per-entity override, auth on/off, the SSR guard, the index barrel, and determinism.
 */

import { describe, expect, it } from 'bun:test';
import {
	buildCollectionFile,
	buildCollectionsIndexFile,
} from '../../../emitters/frontend/emit-collections';
import { _unregisterLibraryPatternForTests, registerLibraryPattern } from '../../../patterns/registry';
import { definePattern } from '../../../patterns/pattern-definition';
import { config, ctx, entry, field, parsedEntity, parsedMap } from './_helpers';

describe('emit-collections — electric (default) branch', () => {
	it('emits electricCollectionOptions + shapeOptions, no queryCollectionOptions', () => {
		const c = ctx([entry('contact', 'contacts')]);
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out).toContain('electricCollectionOptions<');
		expect(out).toContain('shapeOptions:');
		expect(out).not.toContain('queryCollectionOptions');
		expect(out).toContain('electricCollectionOptions<Contact>(');
		expect(out).toContain("import type { Contact } from '../rows/contact';");
		expect(out).not.toContain('schema');
		expect(out).toContain('getKey: (item) => item.id');
	});

	it('guards window access with the SSR check uniformly', () => {
		const c = ctx([entry('contact', 'contacts')]);
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out).toContain("typeof window !== 'undefined' ? window.location.origin : ''");
	});

	it('emits the table-param shape URL form when useTableParam', () => {
		const c = ctx([entry('contact', 'contacts')], { useTableParam: true });
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out).toContain('params: {');
		expect(out).toContain("table: 'contacts',");
	});

	it('the shape table param names the SQL table; the URL path stays on the plural (TABLE-0)', () => {
		const ticket = { ...entry('ticket', 'tickets'), table: 'issues' };
		const withParam = buildCollectionFile(ticket, ctx([ticket], { useTableParam: true }));
		expect(withParam).toContain("table: 'issues',");
		expect(withParam).not.toContain("table: 'tickets'");
		const pathForm = buildCollectionFile(ticket, ctx([ticket]));
		expect(pathForm).toContain('/v1/shape/tickets');
		expect(pathForm).toContain('export const ticketCollection');
	});

	it('emits an auth header when authFunction is set, none when null', () => {
		const withAuth = ctx([entry('contact', 'contacts')], {
			authFunction: 'getAuthorizationHeader',
		});
		const out = buildCollectionFile(entry('contact', 'contacts'), withAuth);
		expect(out).toContain('Authorization: getAuthorizationHeader(),');
		expect(out).toContain("import { getAuthorizationHeader } from '@/lib/collections/auth';");

		const noAuth = ctx([entry('contact', 'contacts')]);
		const out2 = buildCollectionFile(entry('contact', 'contacts'), noAuth);
		expect(out2).not.toContain('Authorization');
	});
});

describe('emit-collections — api branch', () => {
	it("'api' mode emits queryCollectionOptions + queryKey, no shapeOptions", () => {
		const c = ctx([entry('contact', 'contacts')], { globalSyncMode: 'api' });
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out).toContain('queryCollectionOptions({');
		expect(out).toContain("queryKey: ['contacts']");
		expect(out).toContain('queryClient,');
		expect(out).not.toContain('electricCollectionOptions');
		expect(out).not.toContain('shapeOptions');
	});

	it("'api' mode delegates transport to the api client (no inline fetch)", () => {
		const c = ctx([entry('contact', 'contacts')], { globalSyncMode: 'api' });
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out).toContain("import { contactApi } from '../api/contact';");
		expect(out).toContain("import { queryClient } from '../query-client';");
		// pagination-by-default: the list endpoint returns a Page<T>; the collection
		// queryFn unwraps `.items` to seed itself with the first page of rows. async/
		// await (not `.then`) so queryCollectionOptions keeps getKey's item typed.
		expect(out).toContain('queryFn: async (): globalThis.Promise<Contact[]> => {');
		expect(out).toContain('const page = await contactApi.list();');
		expect(out).toContain('return page.items;');
		expect(out).not.toContain('.then((p) => p.items)');
		expect(out).not.toContain('fetch(');
	});
});

describe('emit-collections — API_BASE_URL variant (ported)', () => {
	it('uses ${API_BASE_URL} in the electric shape URL when apiBaseUrlImport is set', () => {
		const c = ctx([entry('contact', 'contacts')], {
			apiBaseUrlImport: '@/config',
		});
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out).toContain("import { API_BASE_URL } from '@/config';");
		expect(out).toContain('`${API_BASE_URL}/contacts`');
	});
});

describe('emit-collections — per-entity override', () => {
	it('global electric + one entity sync:api → that entity is api, siblings electric', () => {
		const contact = entry('contact', 'contacts', 'api');
		const account = entry('account', 'accounts'); // inherits electric
		const c = ctx([contact, account], { globalSyncMode: 'electric' });

		const contactOut = buildCollectionFile(contact, c);
		expect(contactOut).toContain('queryCollectionOptions({');
		expect(contactOut).not.toContain('electricCollectionOptions');

		const accountOut = buildCollectionFile(account, c);
		expect(accountOut).toContain('electricCollectionOptions<');
		expect(accountOut).not.toContain('queryCollectionOptions');
	});

	it('global api + one entity sync:electric → that entity is electric, siblings api', () => {
		const contact = entry('contact', 'contacts', 'electric');
		const account = entry('account', 'accounts'); // inherits api
		const c = ctx([contact, account], { globalSyncMode: 'api' });

		expect(buildCollectionFile(contact, c)).toContain('electricCollectionOptions<');
		expect(buildCollectionFile(account, c)).toContain('queryCollectionOptions({');
	});
});

describe('emit-collections — index barrel', () => {
	it('re-exports each entity sorted by name', () => {
		const c = ctx([entry('zeta', 'zetas'), entry('alpha', 'alphas')]);
		const out = buildCollectionsIndexFile(c);
		const alphaIdx = out.indexOf("export * from './alpha';");
		const zetaIdx = out.indexOf("export * from './zeta';");
		expect(alphaIdx).toBeGreaterThan(-1);
		expect(zetaIdx).toBeGreaterThan(alphaIdx);
	});
});

describe('emit-collections — determinism + banner', () => {
	it('produces byte-identical output for the same context', () => {
		const make = () => ctx([entry('contact', 'contacts')], config());
		const a = buildCollectionFile(entry('contact', 'contacts'), make());
		const b = buildCollectionFile(entry('contact', 'contacts'), make());
		expect(a).toBe(b);
	});

	it('starts with the house @generated banner', () => {
		const c = ctx([entry('contact', 'contacts')]);
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		expect(out.startsWith('// @generated by @pattern-stack/codegen')).toBe(true);
	});
});
