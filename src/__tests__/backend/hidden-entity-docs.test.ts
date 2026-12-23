/**
 * What the API document says of an entity with no REST (ADR-051): nothing of its own, and no route in the words on a key
 * that points at it.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEntityLookup } from '../../../templates/_shared/entity-naming.mjs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

const NEST = { database: 'postgres', orm: 'drizzle' };

/** The description on contact's key to an account declared with these lines, as its create DTO prints it. */
function keyDescription(account: string, target: object = NEST): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-docs-'));
	dirs.push(dir);
	const entity = (name: string, rest: string) =>
		fs.writeFileSync(path.join(dir, `${name}.yaml`), `entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  title:\n    type: string\n${rest}`);
	entity('account', account);
	entity('contact', 'relationships:\n  account:\n    type: belongs_to\n    target: account\n    foreign_key: account_id\n');
	const lookup = createEntityLookup(dir, { tablePrefix: '' });
	const locals = buildBackendLocals(lookup.definition('contact'), { ...withEntities(), entityLookup: lookup, target }) as {
		belongsToFkFields: { zodChainCreate: string }[];
	};
	return /description: '([^']*)'/.exec(locals.belongsToFkFields[0]!.zodChainCreate)![1]!;
}

describe("the words on a key, for the entity it points at", () => {
	it('name the route that lists it', () => {
		expect(keyDescription('')).toStartWith('The id of an existing account (GET /accounts lists them). ');
	});

	it.each([
		['api: false', 'api: false\n', NEST],
		['its commands off', 'generate:\n  commands: false\n', NEST],
		['a project with no HTTP', '', { ...NEST, wiring: 'pattern-stack', http: 'none' }],
	])('name no route for one with none: %s', (_what, account, target) => {
		expect(keyDescription(account, target)).toStartWith('The id of an existing account. The example is a placeholder');
	});
});
