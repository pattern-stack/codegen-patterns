/**
 * EAV-1 — "closed" is two lines, and here is why. Each of the five ways to a value table's rows is asked through its own
 * derivation, for every way the value entity can be written: its routes, the tRPC router, the MCP tools, the commands table
 * and its feed. Both lines close all five; each alone leaves something open.
 *
 * What the refusal tells an author is open (`validateCustomFields`) is held to the same answer.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

import { deriveProjectApiSurface, loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';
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

/** Which of the five the generated files and the feeds really have the value table in, by the name the refusal gives each. */
async function open(lines: string): Promise<string[]> {
	const entitiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closed-'));
	dirs.push(entitiesDir);
	const yamls = set(lines);
	for (const yaml of yamls) fs.writeFileSync(path.join(entitiesDir, `${/name: (\w+)/.exec(yaml)![1]}.yaml`), yaml);
	const ctx = loadProjectApiContext(ROOT, null, { entitiesDir, junctionsDir: '/nonexistent/junctions', relationshipsDir: '/nonexistent/relationships' });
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
	// The lead beside it is in every file, so a file that names nobody can't pass for a closed one.
	for (const file of ['http.ts', 'trpc.ts', 'mcp.ts', 'commands.ts']) expect(files.get(file)).toMatch(/\blead(s|Commands|Routes)?\b/);
	const names = (file: string) => /field-value|fieldValue|field_value/.test(files.get(file)!);
	// Its routes, twice: what Hono's `createApp` mounts, and the ones the derivation gives either target's templates.
	const routes = deriveProjectApiSurface(ctx).entities.field_value!.http.routes.length > 0;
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
	const issues = validateCustomFields(loadEntitiesFromYaml(listEntityYamls(dirs.at(-1)!, [])).successes, { tenancyColumn: 'tenant_id' });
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
