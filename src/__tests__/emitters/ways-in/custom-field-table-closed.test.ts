/**
 * EAV-1 — "closed" is two lines, and here is why. Each of the five ways to a value table's rows is asked through its own
 * derivation, for every way the value entity can be written: its routes, the tRPC router, the MCP tools, the commands table
 * and its feed. Both lines close all five; each alone leaves something open.
 *
 * EAV-2 — what ends every write of the definitions: `generate: { writes: false }` alone does, and so does `commands: false`;
 * `api: false` alone doesn't. Asked of the same derivations, of the definitions, their base, a kind and a part.
 *
 * What the refusal tells an author is open (`validateCustomFields`) is held to the same answer.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { pgTable, PgDialect, uuid, type PgTable } from 'drizzle-orm/pg-core';

import { assertUserInScope, scopeFilter, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../runtime/base-classes/tenant-context';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';
import { scopeOfEntity } from '../../../emitters/relations/scope';
import { validateCustomFields } from '../../../parser/validate-custom-fields';
import { listEntityYamls } from '../../../utils/find-yaml-files';
import { loadEntitiesFromYaml } from '../../../utils/yaml-loader';
import { syncOf, withFrontend, type Doc } from '../../derived/sync/_sync';

const ROOT = '/app/src';
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const field = (name: string, type: string) => `  ${name}: { type: ${type}, required: true }\n`;
const set = (lines: string): string[] => [
	`entity: { name: lead, plural: leads }\ntenant_scoped: true\neav: true\nfields:\n${field('name', 'string')}${field('user_id', 'uuid')}`,
	`entity: { name: field_definition, plural: field_definitions }\nfields:\n${field('entity_type', 'string')}${field('key', 'string')}`,
	`entity: { name: field_value, plural: field_values }\neav_value_table: true\neav_definition_table: field_definition\n${lines}fields:\n` +
		field('entity_type', 'string') + field('entity_id', 'uuid') + field('field_definition_id', 'uuid') + field('user_id', 'uuid') + field('value', 'json'),
];

/** The project's surface, and the text of each generated file by its name. */
function generated(yamls: readonly string[]) {
	const entitiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closed-'));
	dirs.push(entitiesDir);
	for (const yaml of yamls) fs.writeFileSync(path.join(entitiesDir, `${/name: (\w+)/.exec(yaml)![1]}.yaml`), yaml);
	const ctx = loadProjectApiContext(ROOT, null, { entitiesDir, junctionsDir: '/nonexistent/junctions' });
	const files = new Map(
		planComposition({
			relations: ctx.relations,
			modulesDir: `${ROOT}/modules`,
			generatedDir: `${ROOT}/generated`,
			drizzleTypeImport: '@shared/types/drizzle',
			commandsImport: '@shared/commands',
			runtimeImport: (module: string) => `@shared/${module}`,
			waysIn: ['rest', 'trpc', 'mcp'],
			openApiImport: '@shared/openapi',
			access: { source: 'config', coreImport: '@shared/access/index' },
			banner: '// @generated',
			http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
			dryRun: true,
		}).map((f) => [path.basename(f.path), f.content]),
	);
	return { surface: deriveProjectApiSurface(ctx).entities, files };
}

/** Which of the five the generated files and the feeds really have the value table in, by the name the refusal gives each. */
async function open(lines: string): Promise<string[]> {
	const yamls = set(lines);
	const { surface, files } = generated(yamls);
	// The lead beside it is in every file, so a file that names nobody can't pass for a closed one.
	for (const file of ['http.ts', 'trpc.ts', 'mcp.ts', 'commands.ts']) expect(files.get(file)).toMatch(/\blead(s|Commands|Routes)?\b/);
	const names = (file: string) => /field-value|fieldValue|field_value/.test(files.get(file)!);
	// Its routes, twice: what Hono's `createApp` mounts, and the ones the derivation gives either target's templates.
	const routes = surface.field_value!.http.routes.length > 0;
	expect(names('http.ts')).toBe(routes);

	const { feeds } = await syncOf(yamls.map((yaml) => parse(yaml) as Doc), withFrontend());
	return [
		...(routes ? ['REST'] : []),
		...(names('trpc.ts') ? ['tRPC'] : []),
		...(names('mcp.ts') ? ['MCP'] : []),
		...(feeds.some((f) => f.entity === 'field_value') ? ['a feed'] : []),
		...(names('commands.ts') ? ['the commands table'] : []),
	];
}

/** What the refusal says is open, or null when it says nothing. */
function told(): string[] | null {
	const issues = validateCustomFields(loadEntitiesFromYaml(listEntityYamls(dirs.at(-1)!, [])).successes, { tenancyColumn: 'tenant_id', tablePrefix: '' }).filter((i) => i.entity === 'field_value');
	return issues.length === 0 ? null : /Its YAML leaves open: (.*?)\. /.exec(issues[0]!.message)![1]!.split(', ');
}

const API = 'api: false\n';
const COMMANDS = 'generate: { commands: false }\n';

describe("the five ways to a custom-field value table's rows, each asked where it is derived", () => {
	const cases: [string, string, string[]][] = [
		['neither line: all five are open', '', ['REST', 'tRPC', 'MCP', 'a feed', 'the commands table']],
		['only `api: false`: the commands table still has it', API, ['the commands table']],
		['only `generate: { commands: false }`: its feed still runs', COMMANDS, ['a feed']],
		['both: closed', API + COMMANDS, []],
	];
	for (const [name, lines, ways] of cases) {
		it(name, async () => {
			expect(await open(lines)).toEqual(ways);
			expect(told()).toEqual(ways.length === 0 ? null : ways);
		});
	}
});

/** The ways each entity is written by, as the refusal names them: what the generated files really carry. */
function writtenBy(yamls: readonly string[]): Record<string, string[]> {
	const { surface, files } = generated(yamls);
	const wayOf = (entity: string, className: string) => {
		const s = surface[entity]!;
		const inCommands = files.get('commands.ts')!.includes(`${className}Commands`);
		const writes = s.commands.flatMap((c, i) => (c.effect === 'read' ? [] : [`${className}Commands[${i}]`]));
		const carries = (file: string) => writes.some((command) => files.get(file)!.includes(command));
		return [
			...(s.http.routes.some((r) => r.verb !== 'GET') ? ['REST'] : []),
			...(carries('trpc.ts') ? ['tRPC'] : []),
			...(carries('mcp.ts') ? ['MCP'] : []),
			...(inCommands && writes.length > 0 ? ['the commands table'] : []),
		];
	};
	const found = Object.keys(surface).filter((e) => !['lead', 'field_value'].includes(e)).map((e) => [e, wayOf(e, e.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()))] as const);
	return Object.fromEntries(found.filter(([, ways]) => ways.length > 0));
}

/** What the refusal says is open for writing. */
function toldWritten(): Record<string, string[]> {
	const issue = validateCustomFields(loadEntitiesFromYaml(listEntityYamls(dirs.at(-1)!, [])).successes, { tenancyColumn: 'tenant_id', tablePrefix: '' }).find((i) => i.entity === 'field_definition');
	const lists = [/Open for writing: (.*?\))\. /, /Open, and deleting a row there deletes its definitions: (.*?\))\. /].map((list) => list.exec(issue?.message ?? '')?.[1] ?? '');
	if (issue !== undefined && lists.every((list) => list === '')) throw new Error(`names nothing that is open: ${issue.message}`);
	const open = lists.join(', ');
	return Object.fromEntries([...open.matchAll(/'(\w+)' \((.*?)\)/g)].map(([, name, ways]) => [name!, ways!.split(', ')]));
}

describe('what writes the definitions of custom fields, asked where it is derived', () => {
	const [lead, , value] = set(API + COMMANDS) as [string, string, string];
	const DEFINITION_FIELDS = `fields:\n${field('entity_type', 'string')}${field('key', 'string')}`;
	const definition = (lines: string) => `entity: { name: field_definition, plural: field_definitions }\n${lines}${DEFINITION_FIELDS}`;
	const WRITES = 'generate: { writes: false }\n';
	const ALL = ['REST', 'tRPC', 'MCP', 'the commands table'];
	const base = (name: string, kind: string, lines: string) =>
		`entity: { name: ${name}, plural: ${name}s }\ndiscriminator: kind\n${lines}fields:\n  kind: { type: enum, required: true, choices: [${kind}] }\n`;
	const option = (lines: string) =>
		`entity: { name: field_option, plural: field_options }\n${lines}fields:\n${field('label', 'string')}relationships:\n` +
		'  field_definition: { type: part_of, target: field_definition, foreign_key: field_definition_id, inverse: options }\n';

	const part = (name: string, of: string, lines: string) =>
		`entity: { name: ${name}, plural: ${name}s }\n${lines}fields:\n${field('label', 'string')}relationships:\n` +
		`  ${of}: { type: part_of, target: ${of}, foreign_key: ${of}_id, inverse: ${name}s }\n`;
	const inForm = `${definition(WRITES)}relationships:\n  form: { type: part_of, target: form, foreign_key: form_id, inverse: definitions }\n`;
	const form = (lines: string) => `entity: { name: form, plural: forms }\n${lines}fields:\n${field('title', 'string')}`;

	const cases: [string, string[], Record<string, string[]>][] = [
		['what they are a part of open: that one', [inForm, form('')], { form: ALL }],
		['what they are a part of closed: nothing', [inForm, form(WRITES)], {}],
		['a part of their base open: the part', [base('setting', 'field_definition', WRITES), definition(`inherits: setting\n${WRITES}`), part('setting_note', 'setting', '')], { setting_note: ALL }],
		['the base of their part open: that base', [definition(WRITES), base('note', 'field_option', ''), option(`inherits: note\n${WRITES}`)], { note: ALL }],
		['open: all four', [definition('')], { field_definition: ALL }],
		['only `api: false`: the commands table still writes them', [definition(API)], { field_definition: ['the commands table'] }],
		['only added (`insert_only`)', [definition('insert_only: true\n')], { field_definition: ALL }],
		['`writes: false` alone: nothing', [definition(WRITES)], {}],
		['`commands: false` alone: nothing', [definition(COMMANDS)], {}],
		['a kind of an open base: the base', [base('setting', 'field_definition', ''), definition(`inherits: setting\n${WRITES}`)], { setting: ALL }],
		['a base, its kind open: the kind', [base('field_definition', 'crm_field', WRITES), `entity: { name: crm_field, plural: crm_fields }\ninherits: field_definition\nfields:\n${field('code', 'string')}`], { crm_field: ALL }],
		['its part open: the part', [definition(WRITES), option('')], { field_option: ALL }],
		['its part closed: nothing', [definition(WRITES), option(WRITES)], {}],
	];
	for (const [name, yamls, ways] of cases) {
		it(name, () => {
			expect(writtenBy([lead, value, ...yamls])).toEqual(ways);
			expect(toldWritten()).toEqual(ways);
		});
	}
});

describe("definitions whose every row is one person's pass, open: nobody else reads or writes one", () => {
	const [lead, , value] = set(API + COMMANDS) as [string, string, string];
	const FIELDS = `fields:\n${field('entity_type', 'string')}${field('key', 'string')}`;
	const definition = (lines: string) => `entity: { name: field_definition, plural: field_definitions }\n${lines}${FIELDS}`;
	const USER = 'behaviors: [user_tracking]\n';
	const PART = 'relationships:\n  form: { type: part_of, target: form, foreign_key: form_id, inverse: definitions }\n';
	const SETS: Record<string, string[]> = {
		'by themselves': [definition(USER)],
		'through their base': [
			`entity: { name: setting, plural: settings }\ndiscriminator: kind\n${USER}fields:\n  kind: { type: enum, required: true, choices: [field_definition] }\n`,
			definition('inherits: setting\n'),
		],
		'through the row they are a part of': [`entity: { name: form, plural: forms }\n${USER}fields:\n${field('title', 'string')}`, `${definition('')}${PART}`],
	};
	const [TENANT_A, TENANT_B, ANNA, BEN, CLEO] = [1, 2, 3, 4, 5].map((n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`) as [string, string, string, string, string];
	const tables: Record<string, PgTable> = Object.fromEntries(
		['field_definitions', 'settings', 'forms'].map((name) => [name, pgTable(name, { id: uuid('id').primaryKey(), userId: uuid('user_id'), formId: uuid('form_id') })]),
	);
	/** The scope the manifest prints for the definitions, with its tables. The repository's by-id reads, updates and deletes all carry it. */
	const bound = (scope: object): ScopeConfig =>
		Object.fromEntries(
			Object.entries(scope).map(([key, v]) => [key, key === 'table' ? tables[v as string]! : typeof v === 'object' && v !== null ? bound(v) : v]),
		) as unknown as ScopeConfig;

	for (const [whose, yamls] of Object.entries(SETS)) {
		it(whose, async () => {
			generated([lead, value, ...yamls]);
			const { successes } = loadEntitiesFromYaml(listEntityYamls(dirs.at(-1)!, []));
			expect(validateCustomFields(successes, { tenancyColumn: 'tenant_id', tablePrefix: '' })).toEqual([]);

			const byName = new Map(successes.map(({ definition: d }) => [d.entity.name, d]));
			const scope = scopeOfEntity('field_definition', {
				definitions: () => byName.values(),
				definitionOf: (name) => byName.get(name),
				pluralOf: (name) => byName.get(name)?.entity.plural,
				tenancyColumn: 'tenant_id',
				tablePrefix: '',
			});
			const rowsOf = (userId: string, tenantId: string) =>
				withRequester({ userId, tenantId }, () => new PgDialect().sqlToQuery(scopeFilter(tables.field_definitions!, bound(scope!), 'FieldDefinitionRepository')!));
			// Anna, somebody of her tenant, and somebody of another: each is held to the rows of their own user, and to nobody else's.
			for (const [user, tenant] of [[ANNA, TENANT_A], [BEN, TENANT_A], [CLEO, TENANT_B]] as const) {
				const { sql, params } = await rowsOf(user, tenant);
				expect(sql).toMatch(/"user_id" = \$1/);
				expect(sql).not.toMatch(/ or /i);
				expect(params).toEqual([user]);
			}
			// Nor does a write hand a row to somebody else.
			await withRequester({ userId: BEN, tenantId: TENANT_A }, () => {
				expect(() => assertUserInScope(ANNA, 'FieldDefinitionRepository')).toThrow();
				expect(() => assertUserInScope(BEN, 'FieldDefinitionRepository')).not.toThrow();
			});
		});
	}
});
