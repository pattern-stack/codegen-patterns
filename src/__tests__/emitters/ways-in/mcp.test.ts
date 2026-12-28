/**
 * `<generated>/mcp.ts` (MCP-1): a golden over a set with every kind of entity, what it leaves out, and what the emitter
 * refuses. Regenerate: `UPDATE_MCP_GOLDEN=1 bun test src/__tests__/emitters/ways-in/mcp.test.ts`, then read the diff.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { stringify } from 'yaml';

import { describeEntities, undescribedEntities } from '../../../derived/api/describe';
import { exposure } from '../../../derived/api/exposure';
import { loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';
import { mcpRenderer } from '../../../emitters/ways-in/mcp';
import type { WayInInput } from '../../../emitters/ways-in';
import type { WayIn } from '../../../schema/expose';
import { projectWaysIn, unsupportedWaysIn } from '../../../targets/ways-in';

const GOLDEN = path.join(import.meta.dir, '../../../../test/mcp-golden/mcp.ts');
const ROOT = '/app/src';
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function relationsOf(yamls: readonly string[]) {
	const entitiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
	dirs.push(entitiesDir);
	for (const yaml of yamls) fs.writeFileSync(path.join(entitiesDir, `${/name: (\w+)/.exec(yaml)![1]}.yaml`), yaml);
	return loadProjectApiContext(ROOT, null, { entitiesDir, junctionsDir: '/nonexistent/junctions' }).relations;
}

function generated(yamls: readonly string[], waysIn: readonly WayIn[] = ['rest', 'mcp']): Map<string, string> {
	const files = planComposition({
		relations: relationsOf(yamls),
		modulesDir: `${ROOT}/modules`,
		generatedDir: `${ROOT}/generated`,
		drizzleTypeImport: '@shared/types/drizzle',
		commandsImport: '@shared/commands',
		runtimeImport: (module: string) => `@shared/${module}`,
		waysIn,
		openApiImport: '@shared/openapi',
		access: { source: 'config', coreImport: '@shared/access/index' },
		banner: '// @generated',
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		dryRun: true,
	});
	return new Map(files.map((f) => [path.basename(f.path), f.content]));
}

const entity = (name: string, plural: string, { head = '', fields = '', rest = '' }: { head?: string; fields?: string; rest?: string } = {}) =>
	`entity:\n  name: ${name}\n  plural: ${plural}\n${head}fields:\n  title:\n    type: string\n    required: true\n${fields}${rest}`;

const SET = [
	entity('project', 'projects', {
		head: '  context: work\n',
		fields: '  due_on:\n    type: date\n  stage:\n    type: enum\n    choices: [open, done]\n    required: true\n  tags:\n    type: string_array\n',
		rest: 'relationships:\n  tasks:\n    type: has_many\n    target: task\n    foreign_key: project_id\n  vault:\n    type: belongs_to\n    target: secret\n    foreign_key: vault_id\nbehaviors: [timestamps, soft_delete]\nqueries:\n  - name: search\n    filters: [stage]\n    search: title\napi:\n  includes:\n    list:\n      max_depth: 1\n      paths: [tasks]\n    find_by_id:\n      max_depth: 2\n      paths: [tasks, tasks.project]\n',
	}),
	entity('task', 'tasks', {
		head: '  context: work\n',
		rest: 'relationships:\n  project:\n    type: belongs_to\n    target: project\n    foreign_key: project_id\n',
	}),
	// A part, and its owner.
	entity('invoice', 'invoices'),
	entity('line', 'lines', { rest: 'relationships:\n  invoice:\n    type: part_of\n    target: invoice\n    foreign_key: invoice_id\n    inverse: lines\n' }),
	// A base and its kinds.
	'entity:\n  name: document\n  plural: documents\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    required: true\n    choices: [memo, letter]\n  signed_on:\n    type: date\n',
	entity('memo', 'memos', { rest: 'inherits: document\n' }),
	entity('letter', 'letters', { rest: 'inherits: document\n' }),
	entity('reading', 'readings', { rest: 'generate:\n  writes: false\n' }),
	entity('ledger', 'ledgers', { head: '  expose: [rest]\n' }),
	entity('secret', 'secrets', { rest: 'api: false\n' }),
	entity('hush', 'hushes', { rest: 'generate:\n  commands: false\n' }),
];

describe('the generated MCP server', () => {
	it('is what each exposed entity holds and its commands, as the golden holds it', () => {
		const text = generated(SET).get('mcp.ts')!;
		if (process.env.UPDATE_MCP_GOLDEN) fs.writeFileSync(GOLDEN, text);
		expect(text).toBe(fs.readFileSync(GOLDEN, 'utf8'));
	});

	it('never names an entity hidden from MCP, one with no way in, or one with no commands', () => {
		const text = generated(SET).get('mcp.ts')!;
		for (const hidden of ['ledger', 'secret', 'hush']) expect(text).not.toContain(hidden);
		// The key to one is a field like any other, and does not say whose id it is.
		expect(text).toContain("{ name: 'vaultId', type: 'id' },");
		// The same set with nothing hidden has it: what is tested is the line, not the name.
		expect(generated([entity('ledger', 'ledgers')]).get('mcp.ts')).toContain('  ledger: {');
	});

	it('a kind hidden from MCP while its base is there stops the run, since the base gives its rows away', () => {
		const hidden = SET.map((y) => (y.includes('name: letter') ? y.replace('  plural: letters\n', '  plural: letters\n  expose: [rest]\n') : y));
		expect(() => generated(hidden)).toThrow("'letter' is not exposed to mcp, and its base 'document' is");
	});

	it('custom fields are read and written only where the entities that hold them are', () => {
		const lead = entity('lead', 'leads', { rest: 'eav: true\n' });
		const names = (head: string, rest = '') => entity('field_definition', 'field_definitions', { head, rest });
		const values = (head: string, rest = '') =>
			entity('field_value', 'field_values', { head, rest: `eav_value_table: true\neav_definition_table: field_definition\n${rest}` }).replace(
				'fields:\n',
				'fields:\n  entity_type: { type: string, required: true }\n  entity_id: { type: uuid, required: true }\n  field_definition_id: { type: uuid, required: true }\n  user_id: { type: uuid, required: true }\n  value: { type: json }\n',
			);
		// Hidden from MCP alone, they stop the run; with no way in at all they are the entity's own business.
		expect(() => generated([lead, names('  expose: [rest]\n'), values('  expose: [rest]\n')])).toThrow("'field_value' is not exposed to mcp, and 'lead' is: it holds the custom fields");
		const text = generated([lead, names('', 'api: false\n'), values('', 'api: false\n')]).get('mcp.ts')!;
		expect(text).toContain("find_by_id_with_fields: expectCommand('lead find-with-fields', leadCommands[");
		expect(text).not.toContain('field_value');
		expect(text).not.toContain('field_definition');
	});

	it('says which lists a create takes, and none for an owner without parts or with a part closed to MCP (PART-4)', () => {
		const line = (lines = '') =>
			entity('line', 'lines', { rest: `${lines}relationships:\n  invoice:\n    type: part_of\n    target: invoice\n    foreign_key: invoice_id\n    inverse: line_items\n` });
		const text = generated([entity('invoice', 'invoices'), line()]).get('mcp.ts')!;
		expect(text).toContain("takes_parts: [{ name: 'lineItems', entity: 'line', at_most: 100 }],");
		expect(text.match(/takes_parts/g)!.length).toBe(1);
		// A part with no way in: no list, and no word of it. (One closed to MCP alone, under an owner that is open to it, stops the run.)
		expect(generated([entity('invoice', 'invoices'), line('api: false\n')]).get('mcp.ts')).not.toContain('takes_parts');
		expect(generated([entity('invoice', 'invoices')]).get('mcp.ts')).not.toContain('takes_parts');
	});

	it('names the command it means at each place, so a list from another run stops the app', () => {
		expect(generated(SET).get('mcp.ts')).toContain("delete: expectCommand('project delete', projectCommands[4]),");
	});

	it('is written, and mounted, only when the project turns it on', () => {
		const off = generated(SET.filter((y) => !y.includes('expose:')), ['rest']);
		expect(off.has('mcp.ts')).toBe(false);
		expect(off.get('http.ts')).not.toContain('mcp');
		const on = generated(SET).get('http.ts')!;
		expect(on).toContain("import { mcpHandler } from './mcp';");
		expect(on).toContain("mountWayIn(http, { path: '/mcp', prefix, handler: mcpHandler(app) });");
	});

	it('names an entity exposed to MCP alone among those that need to know who is asking', () => {
		const http = generated([entity('draft', 'drafts', { head: '  expose: [mcp]\n', rest: 'behaviors:\n  - user_tracking\n' })]).get('http.ts')!;
		expect(http).toContain("assertSignIn(options?.requester, { routed: ['draft'] });");
	});

	it('is refused under Nest, which has no commands yet, saying where it is generated', () => {
		const config = { target: { wiring: 'nest' }, generate: { mcp: true } };
		expect(projectWaysIn(config)).toEqual(['rest']);
		expect(unsupportedWaysIn(config)).toEqual([
			{ key: 'mcp', message: expect.stringContaining("MCP is generated under target { wiring: pattern-stack, http: hono }, and this project's is { wiring: nest, http: nest }.") },
		]);
	});
});

describe('a hand-written command as a tool', () => {
	const file = (names: readonly string[]) =>
		mcpRenderer.file({
			banner: '',
			runtimeImport: '@shared/mcp',
			commandRuntimeImport: '@shared/commands',
			commandsImport: './commands',
			requesterImport: '@shared/requester',
			openApiImport: '@shared/openapi',
			paginationImport: '@shared/http/page',
			workspaceImport: null,
			entities: [],
			handWritten: [{ listConst: 'extras', apis: "app.module('extras')", offered: names.map((name, index) => ({ index, command: `extra ${index}`, name, effect: 'read' })) }],
		} satisfies WayInInput);

	it('is listed under the name it gives itself', () => {
		expect(file(['add_member'])).toContain("  { tool: 'add_member', command: expectCommand('extra 0', extras[0]), apis: (app) => app.module('extras') },");
	});

	it('is refused under the name of an entity tool, of another command, or one a client would not take', () => {
		expect(() => file(['get_record'])).toThrow("names the tool 'get_record', which is one of the entity tools");
		expect(() => file(['add_member', 'add_member'])).toThrow("which is command 'extra 0'");
		expect(() => file(['members.add'])).toThrow('write lowercase letters');
	});
});

describe('what an entity is described as', () => {
	const described = describeEntities(relationsOf(SET), (d) => exposure(d, 'mcp').exposed);
	const field = (name: string, of: string) => described.get(of)!.fields.find((f) => f.name === name);

	it("a kind's fields are its own and its base's", () => {
		expect(described.get('memo')!.fields.map((f) => f.name)).toEqual(['id', 'kind', 'title', 'signedOn']);
		expect(field('kind', 'memo')).toEqual({ name: 'kind', type: 'choice', one_of: ['memo'] });
		expect(described.get('memo')!.kindOf).toBe('document');
		expect(described.get('document')!.kinds).toEqual(['letter', 'memo']);
	});

	it('a time on a wall is called one, a moment a datetime and a day a date', () => {
		const fields = '  rings_at:\n    type: datetime\n    timezone: false\n  opens_at:\n    type: datetime\n  due_on:\n    type: date\n';
		const all = describeEntities(relationsOf([entity('alarm', 'alarms', { fields })]), () => true);
		expect(Object.fromEntries(all.get('alarm')!.fields.map((f) => [f.name, f.type]))).toMatchObject({
			ringsAt: 'datetime_without_zone',
			opensAt: 'datetime',
			dueOn: 'date',
		});
	});

	it('a synced entity has the fields its answers hold, and so has a kind of one: nothing to ask for or sort by that no answer holds (HTTP-1)', () => {
		const synced = 'behaviors: [external_id_tracking]\n';
		const kinds = '  kind:\n    type: enum\n    choices: [parcel]\n    required: true\n';
		const all = describeEntities(
			relationsOf([
				entity('ticket', 'tickets', { rest: synced }),
				entity('shipment', 'shipments', { head: 'discriminator: kind\n', fields: kinds, rest: synced }),
				'entity:\n  name: parcel\n  plural: parcels\ninherits: shipment\nfields:\n  weight:\n    type: integer\n',
			]),
			() => true,
		);
		const names = (of: string) => all.get(of)!.fields.map((f) => f.name);
		expect(names('ticket')).toEqual(['id', 'title', 'externalId']);
		expect(names('shipment')).toEqual(['id', 'title', 'kind', 'externalId']);
		expect(names('parcel').sort()).toEqual(['externalId', 'id', 'kind', 'title', 'weight']);
		expect(all.get('parcel')!.baseFields.sort()).toEqual(['externalId', 'title']);
		expect(all.get('ticket')!.foundFields ?? names('ticket')).toEqual(names('ticket'));
	});

	it('a day, a choice, a list and a key each say what they are', () => {
		expect(field('dueOn', 'project')).toEqual({ name: 'dueOn', type: 'date', may_be_empty: true });
		expect(field('stage', 'project')).toEqual({ name: 'stage', type: 'choice', one_of: ['open', 'done'] });
		expect(field('tags', 'project')).toMatchObject({ type: 'text', list: true });
		expect(field('invoiceId', 'line')).toEqual({ name: 'invoiceId', type: 'id', points_at: 'invoice' });
		expect(described.get('line')!.partOf).toBe('invoice');
	});

	it('says how low and how high a number may be, where the YAML does', () => {
		const fields = '  fee:\n    type: decimal\n    min: 0.5\n    max: 99.95\n  seats:\n    type: integer\n    min: 0\n  rate:\n    type: decimal\n';
		const text = generated([entity('booking', 'bookings', { fields })]).get('mcp.ts')!;
		expect(text).toContain("{ name: 'fee', type: 'decimal', min: 0.5, max: 99.95, may_be_empty: true },");
		expect(text).toContain("{ name: 'seats', type: 'integer', min: 0, may_be_empty: true },");
		expect(text).toContain("{ name: 'rate', type: 'decimal', may_be_empty: true },");
	});

	it('says what an entity and its fields mean where the YAML does, and nothing where it does not', () => {
		const said = [
			entity('project', 'projects', { head: "  description: A piece of work with a client's name on it.\n", fields: '  due_on:\n    type: date\n    description: |\n      When it is due.\n      No time of day.\n' }),
			'entity:\n  name: document\n  plural: documents\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    required: true\n    choices: [memo]\n    description: Which sort it is.\n',
			entity('memo', 'memos', { rest: 'inherits: document\n' }),
		];
		const text = generated(said).get('mcp.ts')!;
		expect(text).toContain("  project: {\n    about: 'A piece of work with a client\\'s name on it.',\n");
		expect(text).toContain("{ name: 'dueOn', type: 'date', about: 'When it is due. No time of day.', may_be_empty: true },");
		expect(text).toContain("{ name: 'title', type: 'text' },");
		// A kind's own copy of its base's column takes the base's words.
		expect(text).toContain("{ name: 'kind', type: 'choice', about: 'Which sort it is.', one_of: ['memo'] },");
		expect(text.match(/Which sort it is/g)!.length).toBe(2);
	});

	it('gives a client the words as they were written, whatever is in them', () => {
		const hostile = `It's a "thing", \`\${1}\` */ /* of <%= 1 %>\nkinds <% throw 1 %> \\`;
		const yaml = stringify({ entity: { name: 'widget', plural: 'widgets', description: hostile }, fields: { title: { type: 'string', required: true, description: hostile } } });
		const { outputText, diagnostics } = ts.transpileModule(generated([yaml]).get('mcp.ts')!, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
		expect((diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '))).toEqual([]);
		const out = {} as { MCP_ENTITIES: Record<string, { about: string; fields: { name: string; about?: string }[] }> };
		new Function('require', 'exports', outputText)((name: string) => (name === '@shared/commands' ? { expectCommand: () => null } : { widgetCommands: [] }), out);
		const widget = out.MCP_ENTITIES.widget!;
		expect([widget.about, widget.fields.find((f) => f.name === 'title')!.about]).toEqual([hostile.replace('\n', ' '), hostile.replace('\n', ' ')]);
	});

	it('names the entities a client would be told about with no word on what they are', () => {
		const relations = relationsOf([
			entity('project', 'projects', { head: '  description: A piece of work.\n' }),
			entity('task', 'tasks'),
			entity('ledger', 'ledgers', { head: '  expose: [rest]\n' }),
			entity('secret', 'secrets', { rest: 'api: false\n' }),
			entity('bill', 'bills'),
		]);
		expect(undescribedEntities(relations, ['rest', 'mcp'])).toEqual(['bill', 'task']);
		// REST and tRPC tell no client what an entity is, so without MCP nothing is asked for.
		expect(undescribedEntities(relations, ['rest', 'trpc'])).toEqual([]);
	});

	it("leaves out a kind with no way in of its own wherever its name would show, under a base that has one", () => {
		const family = SET.map((y) => (y.includes('name: letter') ? `${y}api: false\n` : y));
		const page = 'entity:\n  name: page\n  plural: pages\nfields:\n  of_kind:\n    type: enum\n    choices_of: document.kind\n    required: true\n';
		const all = describeEntities(relationsOf([...family, page]), (d) => exposure(d, 'mcp').exposed);
		expect(all.has('letter')).toBe(false);
		expect(all.get('document')!.kinds).toEqual(['memo']);
		for (const [of, name] of [['document', 'kind'], ['page', 'ofKind']] as const) {
			expect([of, all.get(of)!.fields.find((f) => f.name === name)!.one_of]).toEqual([of, ['memo']]);
		}
		expect(generated([...family, page]).get('mcp.ts')).not.toContain("'letter'");
		// Nor when the base takes its kinds from its children instead of listing them.
		const growing = [...family, page].map((y) => (y.includes('name: document\n') ? y.replace('choices: [memo, letter]', 'choices: [scan]\n    children_add_choices: true') : y));
		const grown = describeEntities(relationsOf(growing), (d) => exposure(d, 'mcp').exposed);
		for (const [of, name] of [['document', 'kind'], ['page', 'ofKind']] as const) {
			expect([of, grown.get(of)!.fields.find((f) => f.name === name)!.one_of]).toEqual([of, ['scan', 'memo']]);
		}
	});

	it("names a kind's fields that are its base's, and the fields a page has where that isn't all of them", () => {
		expect(described.get('memo')!.baseFields).toEqual(['signedOn']);
		expect(described.get('project')!.baseFields).toEqual([]);
		expect(described.get('project')!.foundFields).toBeNull();
		const short = relationsOf([entity('project', 'projects', { fields: '  size:\n    type: integer\n', rest: 'behaviors: [timestamps]\nshapes:\n  summary: [title]\n' })]);
		expect(describeEntities(short, () => true).get('project')!.foundFields).toEqual(['id', 'title', 'createdAt']);
	});

	it('the one field a search looks for text in, by the name a row has, and none where it takes only filters', () => {
		const search = (rest: string) => `queries:\n  - name: search\n    filters: [title]\n${rest}`;
		const all = describeEntities(relationsOf([entity('memo_note', 'memo_notes', { fields: '  full_text:\n    type: string\n', rest: search('    search: full_text\n') }), entity('plain', 'plains', { rest: search('') }), entity('bare', 'bares')]), () => true);
		expect(['memo_note', 'plain', 'bare'].map((name) => all.get(name)!.queryField)).toEqual(['fullText', null, null]);
	});

	it('the includes are the allowlist, per read', () => {
		expect(described.get('project')!.includes).toEqual({ list: ['tasks'], find_by_id: ['tasks', 'tasks.project'] });
	});
});

describe('the related records a read returns unasked', () => {
	const refers = (name: string, plural: string, target: string, { key = `${target}_id`, more = '', head = '', rest = '' } = {}) =>
		entity(name, plural, { head, rest: `relationships:\n  ${target}:\n    type: belongs_to\n    target: ${target}\n    foreign_key: ${key}\n${more}${rest}` });
	const part = (name: string, plural: string, owner: string, inverse: string, more = '') =>
		`  ${owner}:\n    type: part_of\n    target: ${owner}\n    foreign_key: ${owner}_id\n    inverse: ${inverse}\n${more}`;

	const comesWith = (yamls: readonly string[], name: string) =>
		describeEntities(relationsOf(yamls), (d) => exposure(d, 'mcp').exposed).get(name)!.comesWith;

	it('says a reference may be empty only where it can', () => {
		const set = [
			entity('account', 'accounts', { rest: 'shapes:\n  reference: [title]\n' }),
			entity('binned', 'binneds', { rest: 'behaviors: [soft_delete]\n' }),
			refers('contact', 'contacts', 'account'),
			refers('card', 'cards', 'account', { more: '    nullable: true\n' }),
			refers('note', 'notes', 'binned'),
		];
		const account = { name: 'account', entity: 'account', fields: ['id', 'title'] };
		expect(comesWith(set, 'contact')).toEqual({ one: [account], page: [account] });
		expect(comesWith(set, 'card').one).toEqual([{ ...account, may_be_empty: true }]);
		// The key is required, and the row it names can be deleted, which leaves the record without it.
		expect(comesWith(set, 'note').page).toEqual([{ name: 'binned', entity: 'binned', fields: ['id'], may_be_empty: true }]);
	});

	it('never names a hidden entity', () => {
		const set = [entity('secret', 'secrets', { rest: 'api: false\n' }), refers('holder', 'holders', 'secret')];
		expect(comesWith(set, 'holder')).toEqual({ one: [], page: [] });
		expect(generated(set).get('mcp.ts')).not.toContain('comes_with');
	});

	it("says a person's reference comes, though no tool takes them (PEOPLE-1)", () => {
		const user = (rest: string) =>
			entity('user', 'users', { fields: '  email:\n    type: string\n', rest: `api: false\nshapes:\n  reference: [title]\n${rest}` });
		const member = entity('member', 'members', { rest: 'tenant_scoped: true\nrelationships:\n  user:\n    type: belongs_to\n    target: user\n    foreign_key: user_id\n' });
		const set = (rest: string) => [user(rest), member, refers('purchase', 'purchases', 'user', { key: 'paid_by_id' })];
		const paid = { name: 'user', entity: 'user', fields: ['id', 'title'], may_be_empty: true };
		expect(comesWith(set('seen_through: member\n'), 'purchase')).toEqual({ one: [paid], page: [paid] });
		expect(comesWith(set(''), 'purchase')).toEqual({ one: [], page: [] });
		const server = generated(set('seen_through: member\n')).get('mcp.ts')!;
		expect(server).toContain('comes_with');
		expect(server).not.toContain('email');
	});

	it('gives the parts in full, and what comes inside them, in the read of one record only', () => {
		const set = [
			entity('account', 'accounts'),
			entity('invoice', 'invoices'),
			entity('line', 'lines', { rest: `relationships:\n${part('line', 'lines', 'invoice', 'lines', '  account:\n    type: belongs_to\n    target: account\n    foreign_key: account_id\n')}` }),
			entity('mark', 'marks', { rest: `relationships:\n${part('mark', 'marks', 'line', 'marks')}` }),
		];
		const account = { name: 'account', entity: 'account', fields: ['id'] };
		const marks = { name: 'marks', entity: 'mark', fields: 'all' as const, list: true as const };
		expect(comesWith(set, 'invoice')).toEqual({ one: [{ name: 'lines', entity: 'line', fields: 'all', list: true, comes_with: [account, marks] }], page: [] });
		// A part read by itself has its owner.
		expect(comesWith(set, 'mark').one.map((r) => r.name)).toEqual(['line']);
	});

	const DOCUMENT = 'entity:\n  name: document\n  plural: documents\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    required: true\n    choices: [appendix, memo]\n  signed_on:\n    type: date\n';

	it('gives a kind none, and lists the fields a part that is a kind has there', () => {
		const set = [
			DOCUMENT,
			entity('account', 'accounts'),
			entity('report', 'reports'),
			refers('memo', 'memos', 'account', { rest: 'inherits: document\n' }),
			entity('appendix', 'appendixes', { rest: `inherits: document\nrelationships:\n${part('appendix', 'appendixes', 'report', 'appendixes')}` }),
		];
		expect(comesWith(set, 'memo')).toEqual({ one: [], page: [] });
		const [appendixes] = comesWith(set, 'report').one;
		// `kind` is a column of the kind's table too; `signedOn` is the base's alone, and is not there.
		expect([...(appendixes!.fields as readonly string[])].sort()).toEqual(['id', 'kind', 'reportId', 'title']);
	});

	it('leaves out a column that is in no answer, also in a part that is a kind', () => {
		const copies = '  account:\n    type: belongs_to\n    target: account\n    foreign_key: account_id\n    match: { region: region }\n';
		const set = [
			DOCUMENT,
			entity('account', 'accounts', { fields: '  region:\n    type: string\n    required: true\n' }),
			entity('report', 'reports'),
			entity('appendix', 'appendixes', { rest: `inherits: document\nrelationships:\n${part('appendix', 'appendixes', 'report', 'appendixes', copies)}` }),
		];
		const [appendixes] = comesWith(set, 'report').one;
		// `region` is the account's, copied for the database to check.
		expect([...(appendixes!.fields as readonly string[])].sort()).toEqual(['accountId', 'id', 'kind', 'reportId', 'title']);
	});

	it('has nothing to say for an entity that refers to nothing and owns nothing', () => {
		expect(comesWith([entity('plain', 'plains')], 'plain')).toEqual({ one: [], page: [] });
	});
});
