/**
 * What a write the database refused is answered with, through every way in: the fields' names, and no value (HIDDEN-1).
 * The wording's owner is `runtime/db-constraint-errors.ts`; no way in has one of its own.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Module, Post, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { defineCommand } from '@pattern-stack/wiring/commands';
import { Hono } from 'hono';
import { z } from 'zod';

import { createGrantResolver } from '../../../runtime/access/grant-resolver';
import { attempt } from '../../../runtime/commands';
import { answer } from '../../../runtime/http/hono';
import { callTool, mcpTools, type McpApp } from '../../../runtime/mcp';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';
import type { RequesterPort } from '../../../runtime/requester';
import { mutation, router, trpcWayIn } from '../../../runtime/trpc';
import { servedWayIn } from './_way-in';

const TENANT = '7c0b1f52-6d1e-4c55-9a53-0a4b8f6f2d11';
const refusedBy = (code: string, detail: string) => Object.assign(new Error('failed query'), { cause: { code, detail, constraint: 'notes_c' } });
const REFUSED = {
	'a taken unique value': {
		error: refusedBy('23505', `Key (tenant_id, provider, title)=(${TENANT}, acme, Roof) already exists.`),
		names: ['tenantId', 'provider', 'title'],
		silent: [],
	},
	'a reference that names no row': {
		error: refusedBy('23503', `Key (project_id, tenant_id, provider)=(Roof, ${TENANT}, acme) is not present in table "projects".`),
		// A key of several columns is answered about its reference: the caller sent that one, and not the tenant.
		names: ['projectId'],
		silent: ['tenantId', 'provider'],
	},
};
let refused: Error;

const create = defineCommand({
	name: 'note create',
	summary: 'Create one',
	effect: 'side-effect',
	input: z.object({}),
	run: () => attempt(() => Promise.reject(refused)),
});
const access = createGrantResolver({ source: 'config', grants: {}, defaultRole: 'member' });
const somebody: RequesterPort = { resolve: async () => ({ requester: { userId: 'somebody' } }) };
const trpc = router({ create: mutation('note create', create, () => null) });
const mcp: McpApp<unknown> = {
	entities: { note: { fields: [{ name: 'id', type: 'id' }], includes: {}, table: 'notes', operations: { create }, apis: () => null } },
	handWritten: [],
	days: {},
	pageSize: { default: 20, max: 100 },
	server: { name: 'Notes', version: '1.0.0' },
	jsonSchema: (schema) => z.toJSONSchema(schema) as never,
};
const hono = new Hono().post('/notes', async (c) => answer(c, await create.run(null as never, {}), 201));

@Controller()
class NotesController {
	@Post('notes')
	create(): never {
		throw refused;
	}
}
@Module({ imports: [KnownErrorsModule], controllers: [NotesController] })
class AppModule {}
let nest: INestApplication;
beforeAll(async () => {
	nest = await NestFactory.create(AppModule, { logger: false });
	await nest.listen(0, '127.0.0.1');
});
afterAll(() => nest.close());

const post = (url: string) => new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
/** Each way in, answering with all that it sends. */
const WAYS: Record<string, () => Promise<string>> = {
	'REST on Nest': async () => (await fetch(`${await nest.getUrl()}/notes`, { method: 'POST' })).text(),
	'REST on Hono': async () => (await hono.request('/notes', { method: 'POST' })).text(),
	tRPC: async () => (await servedWayIn(trpcWayIn(trpc, {}), { path: '/trpc', requester: somebody, access })(post('http://app.test/trpc/create'))).text(),
	MCP: async () => JSON.stringify(await callTool(mcpTools(mcp, {}), 'create_record', { entity: 'note', values: {} })),
	'a command': async () => JSON.stringify(await create.run(null as never, {})),
};

for (const [way, ask] of Object.entries(WAYS)) {
	describe(way, () => {
		for (const [what, { error, names, silent }] of Object.entries(REFUSED)) {
			it(`${what}: the answer names the fields, and holds no value of theirs`, async () => {
				refused = error;
				const said = await ask();
				expect(said).toContain(names.join(','));
				expect(said).toContain(names.join(', '));
				for (const value of [TENANT, 'acme', 'Roof', ...silent]) expect(said).not.toContain(value);
			});
		}
	});
}
