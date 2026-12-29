import { describe, expect, it } from 'bun:test';

import { IntegrationConfigSchema } from '../../schema/codegen-config.schema';

describe('the `integration:` block', () => {
	it('refuses `differ`, by name: a sync compares what its sink says (SYNC-DIFF-1)', () => {
		const result = IntegrationConfigSchema.safeParse({ backend: 'drizzle', differ: { unignore: ['deletedAt'] } });
		expect(result.success).toBe(false);
		expect(result.error?.issues.map((i) => i.message).join()).toContain('"differ"');
	});
});
