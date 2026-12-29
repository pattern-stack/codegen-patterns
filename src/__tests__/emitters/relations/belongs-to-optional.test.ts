/** Whether an include over a reference can read back null (`belongsToOptional`): the manifest's `optional`, and the shapes'. */
import { describe, expect, it } from 'bun:test';

import { belongsToOptional } from '../../../emitters/relations/scope';

const scoped = { tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: false, enforcement: 'strict' } as const;
const optional = (rel: object, source: typeof scoped | null, target: typeof scoped | null) =>
	belongsToOptional({ fields: {} } as never, { type: 'belongs_to', foreign_key: 'order_id', ...rel }, source, target);

describe('belongsToOptional and the tenant (KEY-1)', () => {
	it('a required reference between two tenant-scoped entities is always there: the key holds it to the tenant', () => {
		expect(optional({}, scoped, scoped)).toBe(false);
	});
	it('one that may cross can name a row the read leaves out', () => {
		expect(optional({ cross_tenant: true }, scoped, scoped)).toBe(true);
		// A target that isn't tenant-scoped (a membership) is read whole, whoever's it is.
		expect(optional({ cross_tenant: true }, scoped, null)).toBe(false);
	});
	it('one from an entity with no tenant can too, and a nullable one can be empty', () => {
		expect(optional({}, null, scoped)).toBe(true);
		expect(optional({ nullable: true }, scoped, scoped)).toBe(true);
		expect(optional({}, scoped, null)).toBe(false);
	});
});
