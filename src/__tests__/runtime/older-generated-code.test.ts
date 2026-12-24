/**
 * Code generated up to 0.37.1, on this runtime: every name it imports that is gone says the one sentence that helps.
 * The names were read from what 0.37.0, 0.37.1 and main generated for `test/baseline`, against this runtime's exports.
 */
import { describe, expect, it } from 'bun:test';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { upsertSet } from '../../../runtime/base-classes/inheritance';
import { scopedRoot, tableScope, UNSCOPED, type ScopeConfig } from '../../../runtime/base-classes/scope-filters';
import { VENDORED_RUNTIME_FILES } from '../../cli/shared/init-scaffold';

const SENTENCE = /generated code is from an older codegen.*`codegen entity new --all`, then `codegen junction new --all`/;

describe('generated code from an older codegen', () => {
	it('the modules barrel stops at its first import', async () => {
		await expect(import('../../../runtime/nest-db-constraint-filter')).rejects.toThrow(SENTENCE);
	});

	it('the two helpers that are gone do nothing but say so', () => {
		expect(() => upsertSet()).toThrow(SENTENCE);
		expect(() => scopedRoot()).toThrow(SENTENCE);
	});

	it('a relations manifest stops while it loads, so a process with repositories and no service does too', () => {
		// As 0.33.0 to 0.37.1 print them: the scopes are built at load, `scopedRoot` is only called inside a function.
		const contacts = pgTable('contacts', { id: text('id').primaryKey() });
		const manifest = (cfg: object) => {
			const SCOPES = { contacts: tableScope(contacts, cfg as ScopeConfig) };
			return { SCOPES, rootScope: { contacts: () => scopedRoot() } };
		};
		const scope = { tenantScoped: false, softDelete: true, userTracking: false };
		expect(() => manifest({ ...scope, enforcement: 'lenient' })).toThrow(SENTENCE);
		expect(() => manifest(scope)).not.toThrow();
		expect(() => manifest(UNSCOPED)).not.toThrow();
	});

	it('no vendored app gets the old filter file, which would overwrite the copy it has', () => {
		expect(VENDORED_RUNTIME_FILES.map((f) => f.runtime)).not.toContain('nest-db-constraint-filter.ts');
	});
});
