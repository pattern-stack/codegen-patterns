/**
 * Code generated up to 0.37.1, on this runtime: every name it imports that is gone says the one sentence that helps.
 * The names were read from what 0.37.0, 0.37.1 and main generated for `test/baseline`, against this runtime's exports.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { upsertSet } from '../../../runtime/base-classes/inheritance';
import { scopedRoot, tableScope, UNSCOPED, type ScopeConfig } from '../../../runtime/base-classes/scope-filters';
import { ListQuerySchema, listQuerySchema } from '../../../runtime/http/pagination';
import { ZodValidationPipe } from '../../../runtime/pipes/zod-validation.pipe';
import { VENDORED_RUNTIME_FILES } from '../../cli/shared/init-scaffold';

const REPO = resolve(import.meta.dir, '../../..');
const SENTENCE =
	/generated code is from an older codegen.*`codegen relationship new --all` if the app has relationship files, then `codegen entity new --all`, then `codegen junction new --all`/;

describe('generated code from an older codegen', () => {
	it('the modules barrel stops at its first import', async () => {
		await expect(import('../../../runtime/nest-db-constraint-filter')).rejects.toThrow(SENTENCE);
	});

	it('the two helpers that are gone do nothing but say so', () => {
		expect(() => upsertSet()).toThrow(SENTENCE);
		expect(() => scopedRoot()).toThrow(SENTENCE);
	});

	it("an entity's controller stops the app while it loads: 0.32.0, 0.33.0 and 0.37.1 print these same lines", async () => {
		// The list query's file and the lines of the controller that name it, as each of the three printed them for `test/baseline`.
		const dir = mkdtempSync(join(tmpdir(), 'older-controller-'));
		try {
			writeFileSync(join(dir, 'tsconfig.json'), '{ "compilerOptions": { "experimentalDecorators": true } }');
			symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
			writeFileSync(join(dir, 'list-accounts.query.ts'), `import { ListQuerySchema } from '${REPO}/runtime/http/pagination';\nexport const ListAccountsQuerySchema = ListQuerySchema;\n`);
			writeFileSync(
				join(dir, 'account.controller.ts'),
				`import { Controller, Get, Query } from '@nestjs/common';
import { ZodValidationPipe } from '${REPO}/runtime/pipes/zod-validation.pipe';
import { ListAccountsQuerySchema } from './list-accounts.query';
@Controller('accounts')
export class AccountController {
  @Get()
  async getAll(@Query(new ZodValidationPipe(ListAccountsQuerySchema)) query: unknown): Promise<unknown> {
    return query;
  }
}
`,
			);
			await expect(import(join(dir, 'account.controller.ts'))).rejects.toThrow(SENTENCE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('so does what else uses the name that is gone, and a list query of now does not', () => {
		expect(() => (ListQuerySchema as { extend(keys: object): unknown }).extend({})).toThrow(SENTENCE);
		expect(() => new ZodValidationPipe(listQuerySchema({}))).not.toThrow();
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
