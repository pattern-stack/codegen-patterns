/**
 * Frontend emitter — collection emission tests (ADR-038, FE-2).
 *
 * String-level (pure builders, no fs). Includes the cases ported from the
 * deleted backend/frontend-sync-mode.test.ts (electric default, api mode), plus per-entity override, the index barrel, and
 * determinism.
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
	it('names its feed, its row type and its key, and nothing of where the feed is or who asks', () => {
		const ticket = { ...entry('ticket', 'tickets'), table: 'issues' };
		const out = buildCollectionFile(ticket, ctx([ticket], { authFunction: 'getAuthorizationHeader', apiBaseUrlImport: '@/config' }));
		expect(out).toContain("liveCollection<Ticket>('tickets', {");
		expect(out).toContain("import type { Ticket } from '../rows/ticket';");
		expect(out).toContain('getKey: (item) => item.id');
		expect(out).not.toMatch(/issues|queryCollectionOptions|shapeOptions|schema|Authorization|API_BASE_URL|window|url|params/);
	});
});

describe('emit-collections — api branch', () => {
	it("'api' mode emits queryCollectionOptions + queryKey, no shapeOptions", () => {
		const c = ctx([entry('contact', 'contacts')], { globalSyncMode: 'api' });
		const out = buildCollectionFile(entry('contact', 'contacts'), c);
		// Each session has options and a key of its own.
		expect(out).toContain("ofEachSession('contact', (session, andElsewhere) => queryCollectionOptions({");
		expect(out).toContain("queryKey: ['contacts', session]");
		expect(out).toContain('queryClient,');
		expect(out).not.toContain('liveCollection');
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
		// Beside the first page: what other lists and records on the page were answered with (run/rest-rows.ts).
		expect(out).toContain("return andElsewhere(page.items, queryClient.getQueryData<Contact[]>(['contacts', session]));");
		expect(out).not.toContain('.then((p) => p.items)');
		expect(out).not.toContain('fetch(');
	});
});

describe('emit-collections — per-entity override', () => {
	it('global electric + one entity sync:api → that entity is api, siblings electric', () => {
		const contact = entry('contact', 'contacts', 'api');
		const account = entry('account', 'accounts'); // inherits electric
		const c = ctx([contact, account], { globalSyncMode: 'electric' });

		const contactOut = buildCollectionFile(contact, c);
		expect(contactOut).toContain('queryCollectionOptions({');
		expect(contactOut).not.toContain('liveCollection');

		const accountOut = buildCollectionFile(account, c);
		expect(accountOut).toContain('liveCollection<');
		expect(accountOut).not.toContain('queryCollectionOptions');
	});

	it('global api + one entity sync:electric → that entity is electric, siblings api', () => {
		const contact = entry('contact', 'contacts', 'electric');
		const account = entry('account', 'accounts'); // inherits api
		const c = ctx([contact, account], { globalSyncMode: 'api' });

		expect(buildCollectionFile(contact, c)).toContain('liveCollection<');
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
