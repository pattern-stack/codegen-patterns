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

const ROOT = '/app/src';
const TITLE = 'fields:\n  title:\n    type: string\n    required: true\n';

function httpFile(yamls: Record<string, string>): string {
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
		openApiImport: '@shared/openapi',
		banner: '// @generated',
		access: { source: 'config', coreImport: '@shared/access/index' },
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		dryRun: true,
	});
	return files.find((f) => f.path.endsWith('/generated/http.ts'))!.content;
}

const scoped = (yamls: Record<string, string>) => /noRequesterStep\(\[([^\]]*)\]\)/.exec(httpFile(yamls))?.[1];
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

	it("names one with no routes of its own, which a neighbour's read still returns", () => {
		const draft = 'generate:\n  commands: false\nbehaviors:\n  - user_tracking\n';
		const bulletin = 'relationships:\n  draft:\n    type: belongs_to\n    target: draft\n    foreign_key: draft_id\n';
		expect(scoped({ draft: entity('draft', 'drafts', draft), bulletin: entity('bulletin', 'bulletins', bulletin) })).toBe("'draft'");
	});

	it('is empty when no reachable rows depend on who is asking: the app starts, and runs with no requester', () => {
		expect(scoped({ bulletin: entity('bulletin', 'bulletins') })).toBe('');
		expect(scoped({ bulletin: entity('bulletin', 'bulletins'), secret: entity('secret', 'secrets', 'api: false\ntenant_scoped: true\n') })).toBe('');
	});
});
