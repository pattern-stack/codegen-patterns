/**
 * NAME-1 §10: the camelCase rule is one, written twice because the runtime cannot import `src/`. This holds the
 * generator's, the runtime's and the one line the generated service prints for `sort_by` to the same answers.
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { camelCase as runtimeCamelCase } from '../../../runtime/camel-case';
import { camelCase, pascalCase } from '../../config/file-naming.js';
import { includePathKey } from '../../emitters/relations/relation-key.js';
import { familyRelationKey } from '../../schema/inheritance.js';

const ODD_NAMES: readonly (readonly [string, string])[] = [
	['project_id', 'projectId'],
	['a_b_c', 'aBC'],
	['webhook_outbound_contact_sync', 'webhookOutboundContactSync'],
	['a_2', 'a_2'],
	['a_2_b', 'a_2B'],
	['a__b', 'a_B'],
	['_a', 'A'],
	['a_', 'a_'],
	['a1_b', 'a1B'],
	['A_b', 'AB'],
	['a_B', 'a_B'],
	['billing_address_2', 'billingAddress_2'],
	['billing_address_2_id', 'billingAddress_2Id'],
	['line_2_label', 'line_2Label'],
	['', ''],
];

const SERVICE_TEMPLATE = resolve(import.meta.dir, '../../../templates/entity/new/backend/service.ejs.t');

/** The generated service's `sort_by` conversion, taken from the template as it prints it. */
function templateSortColumn(): (name: string) => string {
	const source = readFileSync(SERVICE_TEMPLATE, 'utf-8');
	const match = /resolvedQuery\.sortBy\.replace\(\s*\/(.+?)\/g,/.exec(source);
	if (match === null) throw new Error('service.ejs.t no longer converts sort_by inline: drop this case');
	const pattern = new RegExp(match[1]!, 'g');
	return (name) => name.replace(pattern, (_m, c: string) => c.toUpperCase());
}

describe('one camelCase rule', () => {
	const sortColumn = templateSortColumn();
	it.each(ODD_NAMES)('%s → %s, in the generator, the runtime and the generated sort_by', (name, expected) => {
		expect(camelCase(name)).toBe(expected);
		expect(runtimeCamelCase(name)).toBe(expected);
		expect(sortColumn(name)).toBe(expected);
	});

	it.each(ODD_NAMES)('%s is keyed the same in a relation, an include path and a family edge', (name) => {
		expect(familyRelationKey(name)).toBe(camelCase(name));
		expect(includePathKey(`${name}.${name}`)).toBe(`${camelCase(name)}.${camelCase(name)}`);
	});

	it('pascalCase is camelCase with its first letter upper-cased', () => {
		expect(pascalCase('billing_address_2')).toBe('BillingAddress_2');
		expect(pascalCase('notes_2')).toBe('Notes_2');
		expect(pascalCase('contact_created')).toBe('ContactCreated');
	});
});
