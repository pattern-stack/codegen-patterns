/**
 * NAME-1 §10, through the real command: an app whose names end in `_2` or hold `_2_` generates, and its relations
 * manifest and shapes load. Loading is the check: the manifest reads each foreign key off its table, and each shape's
 * HTTP body is picked from the output schema.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';

import { syncVendoredRuntime } from '../../cli/commands/project-update.js';
import { loadContext } from '../../cli/shared/context.js';
import { grantEverything } from '../../../test/_grant-everything';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(180_000);

const text = { type: 'string', required: true };
const belongsTo = (target: string, foreignKey: string, extra = {}) => ({ type: 'belongs_to', target, foreign_key: foreignKey, ...extra });

const ENTITIES = [
	{ entity: { name: 'site_2', plural: 'sites_2' }, fields: { code_2: text }, unique_indexes: [{ fields: ['code_2'], natural_key: true }] },
	{
		entity: { name: 'account', plural: 'accounts' },
		fields: { address_2: text },
		behaviors: ['timestamps', 'soft_delete', 'user_tracking', 'external_id_tracking'],
		tenant_scoped: true,
		relationships: { home_site_2: belongsTo('site_2', 'home_site_2_id', { nullable: true }) },
		shapes: { reference: ['address_2'], summary: ['address_2'] },
	},
	{
		entity: { name: 'contact', plural: 'contacts' },
		fields: { line_2: text },
		tenant_scoped: true,
		relationships: { billing_address_2: belongsTo('account', 'billing_address_2_id') },
		queries: [{ by: ['billing_address_2_id'] }],
		unique_indexes: [{ fields: ['billing_address_2_id', 'line_2'] }],
		api: { includes: { find_by_id: { max_depth: 1, paths: ['billing_address_2'] } } },
		shapes: { reference: ['line_2'] },
	},
	{
		entity: { name: 'note_2', plural: 'notes_2' },
		fields: { body_2: text },
		relationships: { owner_2: { type: 'part_of', target: 'site_2', foreign_key: 'owner_2_id', inverse: 'all_notes_2' } },
	},
];

/** What the one rule never prints: a `_2` folded away. */
const FOLDED = /\b(?:homeSite2|billingAddress2|owner2|allNotes2|Notes2|Sites2|accountSite2|AccountSite2|address2|line2)(?:Id|s|Module)?\b/;

let root: string;

beforeAll(async () => {
	fs.mkdirSync(path.join(REPO, 'test/tmp'), { recursive: true });
	root = fs.mkdtempSync(path.join(REPO, 'test/tmp/odd-names-'));
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), yaml.stringify({ paths: { entities: 'entities', backend_src: 'src' }, runtime: 'vendored' }));
	fs.mkdirSync(path.join(root, 'entities'));
	for (const doc of ENTITIES) fs.writeFileSync(path.join(root, `entities/${doc.entity.name}.yaml`), yaml.stringify(doc));
	fs.mkdirSync(path.join(root, 'junctions'));
	fs.writeFileSync(path.join(root, 'junctions/account_site_2.yaml'), yaml.stringify({ pattern: 'Junction', between: ['account', 'site_2'] }));
	grantEverything(root);
	for (const noun of ['entity', 'junction']) {
		const run = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), noun, 'new', '--all', '--cwd', root], { cwd: REPO, encoding: 'utf8' });
		if (run.status !== 0) throw new Error(`${noun} new failed:\n${run.stdout}${run.stderr}`);
	}
	syncVendoredRuntime(await loadContext({ cwd: root, skipDetection: true }), false);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const sources = (dir: string): string[] =>
	fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));

describe('an app with odd names', () => {
	test('prints no name with its `_2` folded away, in any generated file', () => {
		const generated = [...sources(path.join(root, 'src/modules')), ...sources(path.join(root, 'src/generated'))];
		expect(generated.length).toBeGreaterThan(30);
		expect(generated.filter((file) => FOLDED.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(root, file))).toEqual([]);
	});

	test('loads its relations manifest, keyed as its tables are', async () => {
		const { relations } = (await import(path.join(root, 'src/generated/relations.ts'))) as { relations: Record<string, { relations: object }> };
		expect(Object.keys(relations.contacts!.relations)).toEqual(['billingAddress_2']);
		expect(Object.keys(relations.accounts!.relations).sort()).toContain('homeSite_2');
		expect(Object.keys(relations.sites_2!.relations)).toContain('allNotes_2');
	});

	test('loads the shapes that name those columns', async () => {
		type Schema = { shape: Record<string, unknown> };
		const account = (await import(path.join(root, 'src/modules/accounts/account.reference.ts'))) as Record<string, Schema>;
		expect(Object.keys(account.AccountReferenceSchema!.shape).sort()).toEqual(['address_2', 'id']);
		const contact = (await import(path.join(root, 'src/modules/contacts/contact.reference.ts'))) as Record<string, Schema>;
		expect(Object.keys(contact.ContactReferenceSchema!.shape).sort()).toEqual(['id', 'line_2']);
		const shapes = (await import(path.join(root, 'src/modules/accounts/account.shapes.ts'))) as Record<string, Schema>;
		expect(Object.keys(shapes.AccountSummarySchema!.shape)).toEqual(expect.arrayContaining(['address_2', 'homeSite_2']));
	});
});
