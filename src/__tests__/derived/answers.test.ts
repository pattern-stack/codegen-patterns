/**
 * HTTP-1: an answer holds the columns its output schema has. The generated code itself, run: every baseline entity's
 * HTTP shapes against its schemas, and a synced family child under Nest, whose reads and writes come back whole. The
 * parity gate holds both HTTP layers to it on Postgres.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Module, type INestApplication, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getColumns } from 'drizzle-orm';
import type { Command } from '@pattern-stack/wiring/commands';
import type { z } from 'zod';

import { withRequester } from '../../../runtime/base-classes/tenant-context';
import { invokeCommand } from '../../../runtime/commands';
import { anyClass, evaluate } from './_evaluate';
import { baselineSet, type DefinitionSet } from './_inputs';
import { renderAllBackendFiles } from './_render';
import { publicRowsFile } from './_public-rows';

const ID = '00000000-0000-4000-8000-000000000001';
const every = (set: DefinitionSet): string[] => set.entities.map((d) => d.entity.name);

describe("a baseline entity's HTTP shapes", () => {
	const set = baselineSet();
	const files = renderAllBackendFiles(set, every(set));
	for (const { entity, inherits } of set.entities) {
		// A family child's routes read flat, not through its shapes: the synced family below.
		if (inherits) continue;
		const shapesFile = [...files.keys()].find((path) => path.endsWith(`/${entity.name.replaceAll('_', '-')}.shapes.ts`));
		if (!shapesFile) continue;
		it(`${entity.name}: each holds the keys its schema lists`, async () => {
			// Custom fields name the scope of the rows they refer to; the relations manifest is a whole-set file, not rendered here.
			const exported = await evaluate(files, shapesFile, { '/generated/relations.ts': { SCOPES: {} } });
			const table = (await evaluate(files, shapesFile.replace('.shapes.ts', '.entity.ts')))[entity.plural] as Parameters<typeof getColumns>[0];
			const Pascal = Object.keys(exported).find((name) => name.endsWith('Shapes'))!.slice(0, -'Shapes'.length);
			const { http } = exported[`${Pascal}Shapes`] as { http: Record<string, true | { columns?: object; with?: object; extras?: object }> };
			for (const [shape, schema] of [['summary', 'SummarySchema'], ['detailed', 'DetailedSchema'], ['asPart', 'AsPartSchema']] as const) {
				const read = http[shape];
				if (read === undefined) continue;
				const { columns, with: hops, extras } = read === true ? {} : read;
				const holds = [...Object.keys(columns ?? getColumns(table)), ...Object.keys(hops ?? {}), ...Object.keys(extras ?? {})];
				expect([shape, holds.sort()]).toEqual([shape, Object.keys((exported[`${Pascal}${schema}`] as z.ZodObject).shape).sort()]);
			}
		});
	}
});

/** A synced base and its one kind: the vendor's columns are the base's, and a child's reads and writes are flat. */
const SYNCED_FAMILY = {
	entities: [
		{
			entity: { name: 'message', plural: 'messages' },
			discriminator: 'kind',
			fields: { kind: { type: 'enum', choices: ['letter', 'note'], required: true }, sent_at: { type: 'datetime', required: true } },
			behaviors: ['timestamps', 'external_id_tracking'],
		},
		{
			entity: { name: 'letter', plural: 'letters' },
			inherits: 'message',
			fields: { title: { type: 'string', required: true } },
			relationships: { author: { type: 'belongs_to', target: 'person', foreign_key: 'author_id', nullable: true } },
			api: { includes: { find_by_id: { max_depth: 1, paths: ['author'] } } },
			queries: [{ name: 'search', filters: ['title'] }],
		},
		{ entity: { name: 'person', plural: 'people', pattern: 'Integrated' }, fields: { name: { type: 'string', required: true } }, behaviors: ['timestamps'] },
		// A link between the two, which is an entity as they are (PART-3).
		{
			entity: { name: 'reader', plural: 'readers', pattern: 'Integrated' },
			fields: { name: { type: 'string', required: true } },
			behaviors: ['timestamps'],
			relationships: {
				message: { type: 'belongs_to', target: 'message', foreign_key: 'message_id' },
				person: { type: 'belongs_to', target: 'person', foreign_key: 'person_id' },
			},
			unique_indexes: [{ fields: ['message_id', 'person_id'], natural_key: true }],
		},
	],
	junctions: [],
} as unknown as DefinitionSet;

it('a synced child with no writes imports only what its controller uses', () => {
	const set = structuredClone(SYNCED_FAMILY) as { entities: { entity: { name: string }; generate?: object }[] };
	set.entities.find((d) => d.entity.name === 'letter')!.generate = { writes: false };
	const controller = renderAllBackendFiles(set as unknown as DefinitionSet, ['letter']).get('src/modules/letters/letter.controller.ts')!;
	expect(controller).toContain("import { publicLetter } from '../../generated/public';");
	expect(controller).toContain("import { publicPage } from '@shared/http/output';");
	expect(controller).not.toContain('RuntimePublicRow');
});

describe('a synced family child under Nest', () => {
	let app: INestApplication;
	let base: string;
	const ROW = {
		id: ID, kind: 'letter', sentAt: '2027-01-01T00:00:00.000Z', externalId: 'x-1', provider: 'crm', providerMetadata: { raw: 'secret' },
		title: 'Hello', authorId: null, createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
	};
	const PAGE = { items: [ROW], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null };
	const ANSWER = Object.fromEntries(Object.entries(ROW).filter(([key]) => !key.startsWith('provider')));

	beforeAll(async () => {
		const files = renderAllBackendFiles(SYNCED_FAMILY, every(SYNCED_FAMILY));
		// The compiled allowlist is the relations emitter's file, not a template's.
		files.set('src/generated/api-includes.ts', 'export const LETTERS_API_INCLUDES = { find_by_id: { author: { author: { columns: { id: true, name: true } } } } };');
		files.set('src/generated/public.ts', publicRowsFile(SYNCED_FAMILY));
		const useCases = anyClass();
		const fakes = { '.use-case.ts': useCases };
		const controllers = [
			// The search first, as the generated module lists them: `/letters/search` is no id.
			(await evaluate(files, 'src/modules/letters/letter-search.controller.ts', fakes)).LetterSearchController as Type,
			(await evaluate(files, 'src/modules/letters/letter.controller.ts', fakes)).LetterController as Type,
		];
		const params = [...new Set(controllers.flatMap((c) => Reflect.getMetadata('design:paramtypes', c) as Type[]))];
		const providers = params.map((provide) => ({
			provide,
			useValue: { execute: async (_id: unknown, include?: object) => (/^(List|Search)/.test(provide.name) ? PAGE : include && 'author' in include ? { ...ROW, author: { id: ID, name: 'Ada' } } : ROW) },
		}));
		@Module({ controllers, providers })
		class AppModule {}
		app = await NestFactory.create(AppModule, { logger: false });
		// A generated route is a 401 without a sign-in: the same person for every request.
		app.use((_req: unknown, _res: unknown, next: () => void) => void withRequester({ userId: 'ann' }, async () => next()));
		await app.listen(0, '127.0.0.1'); // where it is called: a port free on every address may be another process's there
		base = await app.getUrl();
	});
	afterAll(() => app?.close());

	const send = async (method: string, path: string, body?: object): Promise<any> => {
		const res = await fetch(`${base}${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
		return res.json();
	};

	it('leaves the vendor data out of every answer, reads and writes alike', async () => {
		expect(await send('GET', `/letters/${ID}`)).toEqual(ANSWER);
		expect(await send('GET', '/letters')).toEqual({ ...PAGE, items: [ANSWER] });
		expect(await send('GET', '/letters/search?title=Hello')).toEqual({ ...PAGE, items: [ANSWER] });
		expect(await send('POST', '/letters', { title: 'Hello', sentAt: '2027-01-01T00:00:00Z' })).toEqual(ANSWER);
		expect(await send('PATCH', `/letters/${ID}`, { title: 'Hello' })).toEqual(ANSWER);
	});

	it('and keeps the relation the request included', async () => {
		expect(await send('GET', `/letters/${ID}?include=author`)).toEqual({ ...ANSWER, author: { id: ID, name: 'Ada' } });
	});
});

describe('the commands of a synced entity, which tRPC and MCP answer with', () => {
	const target = { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' };
	const WHOLE = { id: ID, name: 'Ada', kind: 'letter', title: 'Hello', externalId: 'x-1', provider: 'crm', providerMetadata: { raw: 'secret' } };
	const given: Record<string, unknown[]> = {};
	const useCases = new Proxy({}, {
		get: (_, key: string) => ({
			execute: async (...args: unknown[]) => {
				given[key] = args;
				return key === 'delete' ? undefined : /^(list|search)$/.test(key) ? { items: [WHOLE], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null } : WHOLE;
			},
		}),
	});
	const INPUT: Record<string, object> = {
		find: { id: ID }, list: {}, search: { title: 'Hello' }, delete: { id: ID },
		create: { name: 'Ada', title: 'Hello', sentAt: '2027-01-01T00:00:00Z' }, update: { id: ID },
	};
	const commandsOf = async (plural: string, name: string) => {
		const files = renderAllBackendFiles(SYNCED_FAMILY, every(SYNCED_FAMILY), { target });
		files.set('src/generated/api-includes.ts', 'export const LETTERS_API_INCLUDES = { find_by_id: {} };');
		files.set('src/generated/public.ts', publicRowsFile(SYNCED_FAMILY));
		return (await evaluate(files, `src/modules/${plural}/${name}.commands.ts`))[`${name}Commands`] as readonly Command<unknown, unknown, unknown>[];
	};
	const run = async (command: Command<unknown, unknown, unknown>, drop: string[] = [], more: object = {}) => {
		const input = { ...Object.fromEntries(Object.entries(INPUT[command.name.split(' ')[1]!]!).filter(([key]) => !drop.includes(key))), ...more };
		const outcome = await invokeCommand(command, useCases, input, {});
		if (!outcome.ok) throw new Error(JSON.stringify(outcome.refusal));
		return outcome.result as { items?: object[] } & object;
	};

	it('a family child: every one picks what it answers, and a delete answers nothing', async () => {
		const commands = await commandsOf('letters', 'letter');
		expect(commands.map((c) => c.name).sort()).toEqual(['create', 'delete', 'find', 'list', 'search', 'update'].map((verb) => `letter ${verb}`));
		for (const command of commands) {
			const result = await run(command, ['name']);
			if (command.name === 'letter delete') expect(result).toBeUndefined();
			else expect([command.name, Object.keys(result.items?.[0] ?? result).filter((key) => key.startsWith('provider'))]).toEqual([command.name, []]);
		}
	});

	it.each([['person', 'people', {}], ['a link', 'readers', { messageId: ID, personId: ID }]] as const)('any other, %s: a write picks, and a read asks for no hidden column', async (_, plural, keys) => {
		for (const command of await commandsOf(plural, plural === 'people' ? 'person' : 'reader')) {
			const verb = command.name.split(' ')[1]!;
			const result = await run(command, ['title', 'sentAt'], verb === 'create' ? keys : {});
			if (verb === 'create' || verb === 'update') expect([verb, Object.keys(result).filter((key) => key.startsWith('provider'))]).toEqual([verb, []]);
			const read = verb === 'find' ? given.findById![1] : verb === 'list' ? (given.list![1] as { read: object }).read : undefined;
			if (read) expect(Object.keys((read as { columns: object }).columns)).toEqual(['id', ...Object.keys(keys), 'name', 'externalId', 'createdAt', 'updatedAt']);
		}
	});
});
