/**
 * The pattern-stack composition refuses a cycle between the modules it builds (PW-3a), the root `entities` module
 * included: an entity with no `context:` is composed in `entities`. A relationship makes no module depend on another
 * (LAYER-1: a service takes only its own repository); what does is a junction across two modules, a family base in
 * another module, and the EAV classes.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function plan(files: Record<string, string>, junctions: Record<string, string> = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'module-cycles-'));
	dirs.push(root);
	fs.mkdirSync(path.join(root, 'entities'));
	fs.mkdirSync(path.join(root, 'junctions'));
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'entities', name), text);
	for (const [name, text] of Object.entries(junctions)) fs.writeFileSync(path.join(root, 'junctions', name), text);
	const relations = loadProjectApiContext(root, null, {
		entitiesDir: path.join(root, 'entities'),
		junctionsDir: path.join(root, 'junctions'),
		relationshipsDir: path.join(root, 'relationships'),
	}).relations;
	return () =>
		planComposition({
			relations,
			modulesDir: path.join(root, 'src/modules'),
			generatedDir: path.join(root, 'src/generated'),
			drizzleTypeImport: '@shared/types/drizzle',
			commandsImport: '@shared/commands',
			runtimeImport: (module: string) => `@shared/${module}`,
			waysIn: ['rest'],
			banner: '// @generated',
			access: { source: 'config', coreImport: '@shared/access/index' },
			dryRun: true,
		});
}

const user = (hasMany: boolean) =>
	[
		'entity:',
		'  name: user',
		'  plural: users',
		'fields:',
		'  name:',
		'    type: string',
		...(hasMany ? ['relationships:', '  contacts:', '    type: has_many', '    target: contact', '    foreign_key: user_id'] : []),
		'',
	].join('\n');
const contact = [
	'entity:',
	'  name: contact',
	'  plural: contacts',
	'  context: crm',
	'fields:',
	'  user_id:',
	'    type: uuid',
	'    foreign_key: users.id',
	'relationships:',
	'  user:',
	'    type: belongs_to',
	'    target: user',
	'    foreign_key: user_id',
	'',
].join('\n');

const JUNCTION_BOTH_SIDES = { 'contact_user.yaml': 'pattern: Junction\nbetween: [contact, user]\n' };

const entity = (name: string, context: string, tail: string[] = []) =>
	['entity:', `  name: ${name}`, `  plural: ${name}s`, `  context: ${context}`, ...tail, 'fields:', '  name:', '    type: string', ''].join('\n');

describe('module cycles', () => {
	it('a relationship across two modules makes neither depend on the other (LAYER-1)', () => {
		// contact (crm) belongs_to user (root), and user has_many contacts back: no service takes the other's repository.
		const files = plan({ 'user.yaml': user(true), 'contact.yaml': contact })();
		const crm = files.find((f) => f.path.endsWith('/modules/crm/module.ts'))!.content;
		const root = files.find((f) => f.path.endsWith('/modules/module.ts'))!.content;
		expect(crm).toContain('dependsOn: []');
		expect(root).toContain('dependsOn: []');
		expect(crm).not.toContain('deps.entities');
	});

	it('refuses a context module and the root module that depend on each other, naming both and the junction', () => {
		// The junction's service takes both ends' repositories, and each end's service takes the junction's.
		const run = plan({ 'user.yaml': user(false), 'contact.yaml': contact }, JUNCTION_BOTH_SIDES);
		expect(run).toThrow('modules must depend on each other one way');
		expect(run).toThrow(/crm → entities → crm|entities → crm → entities/);
		expect(run).toThrow('a junction across two modules makes them depend on each other: contact_user');
	});

	it('composes the same pair when the junction is on one side only', () => {
		const files = plan(
			{ 'user.yaml': user(false), 'contact.yaml': contact },
			{ 'contact_user.yaml': 'pattern: Junction\nbetween: [contact, user]\nexpose_on_parent:\n  left: true\n  right: false\n' },
		)();
		const crm = files.find((f) => f.path.endsWith('/modules/crm/module.ts'))!.content;
		expect(crm).toContain("dependsOn: ['entities']");
	});

	it('names no junction when the cycle is the entities\' own (PW-3c): removing the junction would not fix it', () => {
		// crm ↔ billing through the EAV classes alone: thing (crm, `eav: true`) takes FieldValueService (billing), whose
		// value table takes its definition entity's repository (crm). The one-sided junction sits in billing and adds
		// only billing → crm.
		const fieldValue = [
			'entity:',
			'  name: field_value',
			'  plural: field_values',
			'  context: billing',
			'  pattern: Metadata',
			'eav_value_table: true',
			'eav_definition_table: field_definition',
			'fields:',
			'  entity_type:',
			'    type: string',
			'    required: true',
			'  entity_id:',
			'    type: uuid',
			'    required: true',
			'  field_definition_id:',
			'    type: uuid',
			'    required: true',
			'  user_id:',
			'    type: uuid',
			'  value:',
			'    type: json',
			'',
		].join('\n');
		const run = plan(
			{
				'thing.yaml': entity('thing', 'crm').replace('fields:', 'eav: true\nfields:'),
				'field_definition.yaml': entity('field_definition', 'crm'),
				'field_value.yaml': fieldValue,
				'invoice.yaml': entity('invoice', 'billing'),
			},
			{ 'invoice_thing.yaml': 'pattern: Junction\nbetween: [invoice, thing]\nexpose_on_parent:\n  left: true\n  right: false\n' },
		);
		expect(run).toThrow('modules must depend on each other one way');
		let message = '';
		try {
			run();
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).not.toContain('a junction across two modules');
	});

	it('refuses a context named like a generated system (auth, connections, events…): compose() would throw at boot', () => {
		for (const name of ['auth', 'connections', 'events', 'settings']) {
			const entity = `entity:\n  name: thing\n  plural: things\n  context: ${name}\nfields:\n  label:\n    type: string\n`;
			expect(plan({ 'thing.yaml': entity })).toThrow(`context '${name}' (entity 'thing') would be the module '${name}'`);
		}
	});
});
