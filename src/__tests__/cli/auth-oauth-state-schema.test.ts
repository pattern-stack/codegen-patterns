/**
 * The `auth_oauth_state` table exists twice: the runtime's (package mode, and the type the vendored store is written
 * against) and the Hygen template an install writes. They must be one table, or a vendored app gets a table its own
 * state store can't write (AUTH-1 added two columns to both, ACCESS-2b-2 a third).
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dir, '../../..');
const declarations = (file: string): string => {
	const text = fs.readFileSync(path.join(REPO, file), 'utf8');
	const at = text.indexOf("import { pgTable");
	expect(at).toBeGreaterThan(0);
	return text.slice(at);
};

describe('the auth_oauth_state table', () => {
	test("an install writes the runtime's own table", () => {
		const installed = declarations('templates/subsystem/auth/auth-oauth-state.schema.ejs.t');
		expect(installed).toBe(declarations('runtime/subsystems/auth/auth-oauth-state.schema.ts'));
		expect(installed).toContain("browserKeyHash: text('browser_key_hash').notNull().default('')");
		// Nullable with no default: it goes in with rows in the table, and the release before it writes none.
		expect(installed).toContain("tenantId: text('tenant_id'),");
		expect(installed).toContain("roles: text('roles').array(),");
	});
});
