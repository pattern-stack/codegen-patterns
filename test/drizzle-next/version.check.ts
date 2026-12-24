/** Run by `just test-drizzle-next` before the others, never alone: on the pin it fails, which is its job. */
import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PgDialect } from 'drizzle-orm/pg-core';
import { PgDialect as NextDialect } from 'drizzle-orm-next/pg-core';

import { DRIZZLE_NEXT } from '../../src/config/drizzle-version';

it('drizzle-orm is the release after the pin', () => {
	expect(PgDialect).toBe(NextDialect);
	const file = join(import.meta.dir, '../../node_modules/drizzle-orm/package.json');
	expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(DRIZZLE_NEXT);
});
