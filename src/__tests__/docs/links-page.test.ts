/**
 * The page every refusal points at (PART-3), `consumer-skills/entities/links.md`, held to the generator: its files are
 * taken from the page as written, generated together, and read back through everything that reads an entity.
 *
 * A link has no kind of its own, so nothing special may be needed for it to be scoped, asked for a requester, indexed,
 * fed, permitted and offered over tRPC and MCP. Each is one case here, for an owned link and one neither side owns.
 *
 * Types and rows are held elsewhere, on the same files: `person_organization` is copied into the relationship smoke
 * (`tsc`) and the scaffold (Postgres), and the last case here holds the copy to the page.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';

import { grantEverything } from '../../../test/_grant-everything';
import { analyzeDomain } from '../../index';
import { serializeDomainGraph } from '../../analyzer/serialize-graph';
import { transformToEntity } from '../../parser/load-entities';
import { validateLinks } from '../../parser/validate-links';
import { validateReferences } from '../../parser/validate-references';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { deriveProjectFromSet } from '../derived/_project';

type Doc = Record<string, any>;

const ROOT = path.resolve(import.meta.dir, '../../..');
const PAGE = fs.readFileSync(path.join(ROOT, 'consumer-skills/entities/links.md'), 'utf8');

/** Each `# <folder>/<name>.yaml` block of the page, by that path. */
const blocks = new Map(
	[...PAGE.matchAll(/^```yaml\n(# (\w+\/\w+\.yaml)\b[\s\S]*?)^```$/gm)].map((m) => [m[2]!, m[1]!] as const),
);
const block = (file: string): Doc => {
	const text = blocks.get(file);
	if (text === undefined) throw new Error(`links.md shows no ${file}`);
	return parse(text);
};

const LINKS = ['opportunity_contact', 'employment', 'contact_link', 'person_organization'];

const plain = (name: string, extra: Doc = {}): Doc => ({
	entity: { name, plural: name === 'opportunity' ? 'opportunities' : `${name}s`, ...(extra.entity ?? {}) },
	...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'entity')),
	fields: { name: { type: 'string', required: true } },
});

/** What the page's links join. `contact` is the page's own block, which shows only its two reads of the self-link. */
const ENDS: Doc[] = [
	{ ...plain('contact', { entity: { sync: 'electric' } }), ...block('entities/contact.yaml') },
	plain('account', { entity: { sync: 'electric' } }),
	plain('opportunity', { entity: { sync: 'electric' }, behaviors: ['soft_delete'] }),
	parse(fs.readFileSync(path.join(ROOT, 'test/smoke/fixtures/crm/person.yaml'), 'utf8')),
	parse(fs.readFileSync(path.join(ROOT, 'test/smoke/fixtures/crm/organization.yaml'), 'utf8')),
];

const CONFIG = {
	runtime: 'package',
	paths: { entities: 'entities' },
	target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' },
	generate: { trpc: true, mcp: true },
};

let root: string;
let run: { status: number | null; out: string };
const read = (rel: string) => fs.readFileSync(path.join(root, 'src', rel), 'utf8');

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'links-page-'));
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), stringify(CONFIG));
	const write = (doc: Doc) => fs.writeFileSync(path.join(root, 'entities', `${doc.entity.name}.yaml`), stringify(doc));
	for (const end of ENDS) write(end);
	for (const name of LINKS) {
		const doc = block(`entities/${name}.yaml`);
		// Both ends of these two sync, so the links may: the one line an author adds.
		if (name === 'employment' || name === 'opportunity_contact') doc.entity.sync = 'electric';
		write(doc);
	}
	grantEverything(root);
	const r = spawnSync('bun', [path.join(ROOT, 'src/cli/index.ts'), 'entity', 'new', '--all', '--force'], { cwd: root, encoding: 'utf8' });
	run = { status: r.status, out: `${r.stdout}${r.stderr}` };
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('links.md, generated as written', () => {
	it('every entity it shows generates', () => {
		expect([...blocks.keys()].filter((file) => file.startsWith('entities/')).sort()).toEqual(
			[...LINKS, 'contact'].map((name) => `entities/${name}.yaml`).sort(),
		);
		expect(`exit ${run.status}\n${run.status === 0 ? '' : run.out}`).toBe('exit 0\n');
	});

	it('scoped: by what the link declares, and by its owner', () => {
		const manifest = read('generated/relations.ts');
		expect(manifest).toContain(
			"PERSON_ORGANIZATIONS_SCOPE = tableScope(schema.person_organizations, { tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: true })",
		);
		expect(manifest).toMatch(/OPPORTUNITY_CONTACTS_SCOPE = tableScope\(schema\.opportunity_contacts, \{[^\n]*ownerScope: \{ table: schema\.opportunities, key: 'opportunityId'/);
		expect(manifest).toContain('employments: tableScope(schema.employments, UNSCOPED)');
		for (const table of ['person_organizations', 'opportunity_contacts', 'employments', 'contact_links']) {
			expect(manifest).toContain(`${table}: scopeSql(SCOPES.${table})`);
		}
	});

	it('every link is among the entities an app must have a sign-in for', () => {
		const routed = /assertSignIn\(options\?\.requester, \{ routed: \[([^\]]*)\]/.exec(read('generated/http.ts'))?.[1] ?? '';
		expect([...routed.matchAll(/'(\w+)'/g)].map((m) => m[1]!).sort()).toEqual([...ENDS.map((doc) => doc.entity.name as string), ...LINKS].sort());
	});

	it('indexed: the pair and both ends, an owner’s key by the pair’s own index', () => {
		const link = read('modules/person-organizations/person-organization.entity.ts');
		expect(link).toContain(
			// Its rows are one user's, so the pair is one per person (UNIQUE-1).
			"uniqueIndex('person_organizations_unique_idx').on(tCols.tenantId, tCols.personId, tCols.organizationId, tCols.type, tCols.validFrom, tCols.userId)",
		);
		expect(link).toContain("index('person_organizations_tenant_id_organization_id_idx').on(tCols.tenantId, tCols.organizationId)");
		expect(link).toContain("check('person_organizations_confidence_range_check'");
		const owned = read('modules/opportunity-contacts/opportunity-contact.entity.ts');
		expect(owned).toContain(".on(tCols.opportunityId, tCols.contactId)");
		expect(owned).toContain("index('opportunity_contacts_contact_id_idx').on(tCols.contactId)");
		expect(owned).not.toContain('opportunity_contacts_opportunity_id_idx');
		expect(read('modules/employments/employment.entity.ts')).toContain("index('employments_account_id_idx').on(tCols.accountId)");
		expect(read('modules/contact-links/contact-link.entity.ts')).toContain("index('contact_links_to_contact_id_idx').on(tCols.toContactId)");
	});

	it('fed: a live feed when it asks for one, read under its own permission or its owner’s', () => {
		const feeds = read('generated/sync/feeds.ts');
		const feed = (id: string) => new RegExp(`id: '${id}',[\\s\\S]*?permissions: \\[([^\\]]*)\\]`).exec(feeds)?.[1];
		expect(feed('employments')).toBe("'employment.read'");
		expect(feed('opportunity_contacts')).toBe("'opportunity.read'");
		expect(feeds).not.toContain('person_organizations');
		// The rule of an owned link reads its owner's rows, so they are published too.
		const published = read('generated/sync/electric.sql');
		for (const table of ['employments', 'opportunity_contacts', 'opportunities']) expect(published).toContain(table);
	});

	it('permitted: a link has the four of any entity, an owned one its owner’s', () => {
		const permissions = read('generated/permissions.ts');
		for (const action of ['read', 'create', 'update', 'delete']) expect(permissions).toContain(`'person_organization.${action}'`);
		expect(permissions).not.toContain("'opportunity_contact.");
	});

	it('offered over tRPC and MCP as over REST', () => {
		for (const way of ['generated/trpc.ts', 'generated/mcp.ts']) {
			const file = read(way);
			for (const name of ['personOrganization', 'opportunityContact', 'employment', 'contactLink']) expect(file).toContain(`${name}Commands`);
		}
	});

	it('answered with what it joins: MCP says a record brings both ends, and its operations are in the API document’s groups', () => {
		const comes = /'?person_organization'?: \{[\s\S]*?comes_with: \{\s*find_by_id: \[([\s\S]*?)\]\s*,\s*list:/.exec(read('generated/mcp.ts'))?.[1] ?? '';
		expect([...comes.matchAll(/name: '(\w+)', entity: '(\w+)'/g)].map((m) => [m[1], m[2]])).toEqual([['person', 'person'], ['organization', 'organization']]);
		expect(read('generated/openapi-groups.ts')).toContain('"person_organizations"');
	});

	it('taken in: `valid_from` and `is_active` are in the create body, and the tenant and the user are not', () => {
		const dto = read('modules/person-organizations/dto/create-person-organization.dto.ts');
		expect(dto).toMatch(/validFrom: z\.coerce\.date[^\n]*\(\),/);
		expect(dto).toContain('isActive: z.boolean().default(true),');
		expect(dto).not.toMatch(/tenantId|userId/);
	});

	it('each is a link to the project graph, by its two ends', async () => {
		const { graph } = await analyzeDomain(path.join(root, 'entities'), {
			nonEntityDirs: [],
			junctionsDir: path.join(root, 'junctions'),
			tenancyColumn: 'tenant_id',
			tablePrefix: '',
			syncMode: 'api',
		});
		const { entities } = serializeDomainGraph(graph, { tenancyColumn: 'tenant_id' });
		expect(Object.fromEntries(LINKS.map((name) => [name, entities[name]!.linkEnds]))).toEqual({
			opportunity_contact: ['opportunity', 'contact'],
			employment: ['contact', 'account'],
			contact_link: ['contact', 'contact'],
			person_organization: ['person', 'organization'],
		});
	});
});

it('the `table:` row keeps the old table under `tables.prefix`, which the old kind ignored', () => {
	const row = /^\| `table:` \|.*$/m.exec(PAGE)![0];
	const written = /with `tables\.prefix`.*`table: (\w+)`/i.exec(row)?.[1];
	expect(written).toBe('person_organizations');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'links-prefix-'));
	try {
		fs.mkdirSync(path.join(dir, 'entities'));
		fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), stringify({ runtime: 'package', paths: { entities: 'entities' }, tables: { prefix: 'app_' } }));
		const link = block('entities/person_organization.yaml');
		for (const doc of [...ENDS.slice(3), { ...link, entity: { ...link.entity, table: written } }]) {
			fs.writeFileSync(path.join(dir, 'entities', `${doc.entity.name}.yaml`), stringify(doc));
		}
		grantEverything(dir);
		const r = spawnSync('bun', [path.join(ROOT, 'src/cli/index.ts'), 'entity', 'new', '--all', '--force'], { cwd: dir, encoding: 'utf8' });
		expect(r.status).toBe(0);
		const table = (file: string) => /pgTable\(\s*'(\w+)'/.exec(fs.readFileSync(path.join(dir, 'src/modules', file), 'utf8'))?.[1];
		expect(table('person-organizations/person-organization.entity.ts')).toBe('person_organizations');
		expect(table('persons/person.entity.ts')).toBe('app_persons');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

it('the refusal and the warnings it shows are the generator’s own, word for word, and all of them', () => {
	const own = { behaviors: ['user_tracking'] };
	const pair = (a: string, b: string, extra: Doc = {}): Doc => ({
		entity: { name: `${a}_${b}`, plural: `${a}_${b}s` },
		fields: {},
		relationships: Object.fromEntries([a, b].map((end) => [end, { type: 'belongs_to', target: end, foreign_key: `${end}_id` }])),
		unique_indexes: [{ fields: [`${a}_id`, `${b}_id`], natural_key: true }],
		...extra,
	});
	const set = [plain('memo', own), plain('user'), plain('topic'), plain('company', { tenant_scoped: true })];
	const links = [pair('company', 'topic'), pair('memo', 'user', own), pair('memo', 'topic')];
	const parsed = [...set, ...links].map((doc) =>
		transformToEntity({ success: true, definition: EntityDefinitionSchema.parse(doc), filePath: `${doc.entity.name}.yaml` }, ''),
	);
	const tenancy = { tenancyColumn: 'tenant_id', tablePrefix: '', tenantEntity: null };
	const said = [...validateReferences(parsed, tenancy), ...validateLinks(parsed, tenancy)];
	const shown = [...PAGE.matchAll(/(?:^> .*\n)+/gm)].map((m) => m[0].replace(/^> /gm, '').trim().replace(/\s+/g, ' '));
	expect(shown).toEqual(said.map((i) => i.message));
	expect(said.map((i) => i.severity)).toEqual(['error', 'warning', 'warning']);
});

it('says what becomes of an `order:` on one end’s finder: the end’s own finder takes it, as a finder by two columns keeps it', () => {
	const link = block('entities/person_organization.yaml');
	const order = 'valid_from desc';
	const queries = [{ by: ['person_id'], order }, { by: ['person_id', 'type'], order }];
	const entities = [...ENDS.slice(3), { ...link, queries }].map((doc) => EntityDefinitionSchema.parse(doc));
	const { methods } = deriveProjectFromSet({ entities, junctions: [] }).entities.person_organization!.repository;
	expect(Object.fromEntries(methods.filter((m) => m.name.startsWith('findByPersonId')).map((m) => [m.name, m.order]))).toEqual({
		findByPersonId: { column: 'valid_from', direction: 'desc' },
		findByPersonIdAndType: { column: 'valid_from', direction: 'desc' },
	});
	expect(PAGE).toMatch(/^\| `queries:` \|.*the end's own finder, which takes the entry's `order:`/m);
});

it('the file it moves a `relationship:` file to is the one the smoke compiles and the scaffold runs', () => {
	const page = blocks.get('entities/person_organization.yaml');
	for (const copy of ['test/smoke/fixtures/crm/person_organization.yaml', 'test/scaffold/entities/person-organization-scaffold.yaml']) {
		expect(fs.readFileSync(path.join(ROOT, copy), 'utf8')).toBe(page!);
	}
});
