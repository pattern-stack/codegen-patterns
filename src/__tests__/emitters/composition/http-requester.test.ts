/**
 * Which entities `createApp` refuses to serve with nobody to ask who is asking (WAYS-1): the ones whose rows
 * depend on it, read from each entity's scope, the one its repository and the relations manifest carry.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';
import type { WayIn } from '../../../schema/expose';

const ROOT = '/app/src';
const TITLE = 'fields:\n  title:\n    type: string\n    required: true\n';

function httpFile(yamls: Record<string, string>, waysIn: WayIn[]): string {
	const entitiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-requester-'));
	for (const [name, yaml] of Object.entries(yamls)) fs.writeFileSync(path.join(entitiesDir, `${name}.yaml`), yaml);
	const files = planComposition({
		relations: loadProjectApiContext(ROOT, null, {
			entitiesDir,
			junctionsDir: '/nonexistent/junctions',
			relationshipsDir: '/nonexistent/relationships',
		}).relations,
		modulesDir: `${ROOT}/modules`,
		generatedDir: `${ROOT}/generated`,
		drizzleTypeImport: '@shared/types/drizzle',
		commandsImport: '@shared/commands',
		runtimeImport: (module: string) => `@shared/${module}`,
		waysIn,
		openApiImport: '@shared/openapi',
		banner: '// @generated',
		access: { source: 'config', coreImport: '@shared/access/index' },
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		dryRun: true,
	});
	return files.find((f) => f.path.endsWith('/generated/http.ts'))!.content;
}

const scoped = (yamls: Record<string, string>, waysIn: WayIn[] = ['rest']) => /noRequesterStep\(\[([^\]]*)\]\)/.exec(httpFile(yamls, waysIn))?.[1];
const entity = (name: string, plural: string, rest = '') => `entity:\n  name: ${name}\n  plural: ${plural}\n${rest}\n${TITLE}`;

describe("the entities createApp can't serve without a requester", () => {
	it('names one scoped by workspace, by user, through its base and through its owner; not an open one, or one with no way in', () => {
		expect(
			scoped({
				bulletin: entity('bulletin', 'bulletins', 'behaviors:\n  - timestamps\n  - soft_delete\n'),
				task: entity('task', 'tasks', 'tenant_scoped: true\n'),
				secret: entity('secret', 'secrets', 'api: false\ntenant_scoped: true\n'),
				draft: entity('draft', 'drafts', 'behaviors:\n  - user_tracking\n'),
				passage: entity(
					'passage',
					'passages',
					'relationships:\n  draft:\n    type: part_of\n    target: draft\n    foreign_key: draft_id\n    inverse: passages\n',
				),
				item: 'entity:\n  name: item\n  plural: items\ndiscriminator: kind\nbehaviors:\n  - user_tracking\nfields:\n  kind:\n    type: enum\n    choices: [book]\n    required: true\n',
				book: entity('book', 'books', 'inherits: item\n'),
			}),
		).toBe("'book', 'draft', 'item', 'passage', 'task'");
	});

	it("reads a kind's workspace from its base, which alone declares it", () => {
		expect(
			scoped({
				item: 'entity:\n  name: item\n  plural: items\ndiscriminator: kind\ntenant_scoped: true\nfields:\n  kind:\n    type: enum\n    choices: [book]\n    required: true\n  tenant_id:\n    type: uuid\n    required: true\n',
				book: entity('book', 'books', 'inherits: item\n'),
			}),
		).toBe("'book', 'item'");
	});

	it("names a base through a kind's own owner (FAM-2)", () => {
		const partOf = (owner: string) =>
			`relationships:\n  ${owner}:\n    type: part_of\n    target: ${owner}\n    foreign_key: ${owner}_id\n    inverse: parts\n`;
		expect(
			scoped({
				item: 'entity:\n  name: item\n  plural: items\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    choices: [book]\n    required: true\n',
				shelf: entity('shelf', 'shelves', 'behaviors:\n  - user_tracking\n'),
				book: entity('book', 'books', `inherits: item\n${partOf('shelf')}`),
			}),
		).toBe("'book', 'item', 'shelf'");
	});

	it("names a kind whose reads go through that base, though its own rows follow nobody (FAM-2)", () => {
		const base = 'entity:\n  name: item\n  plural: items\napi: false\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    choices: [book, print]\n    required: true\n';
		const partOf = 'relationships:\n  shelf:\n    type: part_of\n    target: shelf\n    foreign_key: shelf_id\n    inverse: parts\n';
		expect(
			scoped({
				item: base,
				shelf: entity('shelf', 'shelves', 'api: false\nbehaviors:\n  - user_tracking\n'),
				book: entity('book', 'books', `api: false\ninherits: item\n${partOf}`),
				print: entity('print', 'prints', 'inherits: item\n'),
			}),
		).toBe("'print'");
	});

	it('names an entity only tRPC reaches, for its own rows and for a base that follows another kind\'s owner (ADR-051, FAM-2)', () => {
		const onlyTrpc = (name: string, plural: string, rest = '') => `entity:\n  name: ${name}\n  plural: ${plural}\n  expose: [trpc]\n${rest}\n${TITLE}`;
		const base = 'entity:\n  name: item\n  plural: items\napi: false\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    choices: [book, print]\n    required: true\n';
		const partOf = 'relationships:\n  shelf:\n    type: part_of\n    target: shelf\n    foreign_key: shelf_id\n    inverse: parts\n';
		const set = {
			item: base,
			shelf: entity('shelf', 'shelves', 'api: false\nbehaviors:\n  - user_tracking\n'),
			book: entity('book', 'books', `api: false\ninherits: item\n${partOf}`),
			print: onlyTrpc('print', 'prints', 'inherits: item\n'),
			task: onlyTrpc('task', 'tasks', 'tenant_scoped: true\n'),
			label: onlyTrpc('label', 'labels'),
		};
		expect(scoped(set, ['rest', 'trpc'])).toBe("'print', 'task'");
	});

	it('does not name one with its commands off: it has no way in, so every read leaves it out (ADR-051)', () => {
		const draft = 'generate:\n  commands: false\nbehaviors:\n  - user_tracking\n';
		const bulletin = 'relationships:\n  draft:\n    type: belongs_to\n    target: draft\n    foreign_key: draft_id\n';
		expect(scoped({ draft: entity('draft', 'drafts', draft), bulletin: entity('bulletin', 'bulletins', bulletin) })).toBe('');
		// With its commands on, the neighbour's read returns it, and it is named.
		const on = entity('draft', 'drafts', 'behaviors:\n  - user_tracking\n');
		expect(scoped({ draft: on, bulletin: entity('bulletin', 'bulletins', bulletin) })).toBe("'draft'");
	});

	it("names the ones that hold an entity's custom fields, with no way in of their own", () => {
		const values =
			'entity:\n  name: field_value\n  plural: field_values\neav_value_table: true\neav_definition_table: field_definition\napi: false\ntenant_scoped: true\n' +
			'fields:\n  entity_type: { type: string, required: true }\n  entity_id: { type: uuid, required: true }\n  field_definition_id: { type: uuid, required: true }\n  user_id: { type: uuid, required: true }\n  value: { type: json }\n';
		const names = entity('field_definition', 'field_definitions', 'api: false\n');
		expect(scoped({ lead: entity('lead', 'leads', 'eav: true\n'), field_value: values, field_definition: names })).toBe("'field_value'");
		expect(scoped({ lead: entity('lead', 'leads'), field_value: values, field_definition: names })).toBe('');
	});

	it('is empty when no reachable rows depend on who is asking: the app starts, and runs with no requester', () => {
		expect(scoped({ bulletin: entity('bulletin', 'bulletins') })).toBe('');
		expect(scoped({ bulletin: entity('bulletin', 'bulletins'), secret: entity('secret', 'secrets', 'api: false\ntenant_scoped: true\n') })).toBe('');
	});
});
