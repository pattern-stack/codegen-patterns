/**
 * No browser and no cache keeps an answer (`cache-control: no-store`), on each server: what it says depends on who asked, and a
 * Back button would show it to whoever is signed in by then. An app that says itself who may keep one is not overruled.
 */
import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Get, Header, HttpCode, Module, Post, UseGuards, type CanActivate } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Hono } from 'hono';

import { createGrantResolver } from '../../../runtime/access';
import { NotFoundError, UnauthorizedError } from '../../../runtime/errors';
import { BODY_LIMIT_BYTES, requesterStep, useNestBodyLimit, useNestFallbacks, whoIsAsking } from '../../../runtime/http/hono';
import { AccessModule } from '../../../runtime/nest-access.module';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';

/** Says who may keep the answer to a request: its `cache-control`, after its status. */
type Ask = (path: string, init?: RequestInit) => Promise<string>;
interface Served {
	readonly ask: Ask;
	stop(): Promise<unknown>;
}
const said = (res: Response): string => `${res.status} ${res.headers.get('cache-control')}`;

const refuses: CanActivate = {
	canActivate: () => {
		throw new UnauthorizedError('nobody is signed in');
	},
};
@Controller()
class RowsController {
	@Get('rows') rows(): string[] {
		return ['a row'];
	}
	@Get('refused') @UseGuards(refuses) refused(): string[] {
		return ['a row'];
	}
	@Get('missing') missing(): never {
		throw new NotFoundError('no such row');
	}
	@Get('crash') crash(): never {
		throw new Error('boom');
	}
	@Get('nothing') @HttpCode(204) nothing(): void {}
	@Get('own') @Header('Cache-Control', 'private, max-age=60') own(): string[] {
		return ['the same for a minute'];
	}
	@Post('rows') create(): string[] {
		return ['made'];
	}
}

const NEST = [AccessModule.forRoot({ source: 'config', grants: {}, defaultRole: null, tenants: false, routed: [] }), KnownErrorsModule];
@Module({ imports: NEST, controllers: [RowsController] })
class AppModule {}

let files: string;
beforeAll(() => {
	files = mkdtempSync(join(tmpdir(), 'kept-'));
	writeFileSync(join(files, 'app.js'), 'the page');
});
afterAll(() => rmSync(files, { recursive: true, force: true }));

const nest = (adapter: () => ExpressAdapter) => async (): Promise<Served> => {
	const app = await NestFactory.create<NestExpressApplication>(AppModule, adapter(), { logger: false, abortOnError: false });
	if (app.getHttpAdapter().getType() === 'express') {
		app.useStaticAssets(files, { prefix: '/files', maxAge: '1h' });
		app.useStaticAssets(files, { prefix: '/plain-files' });
	}
	await app.listen(0, '127.0.0.1');
	const base = await app.getUrl();
	return { ask: async (path, init) => said(await fetch(`${base}${path}`, init)), stop: () => app.close() };
};

/** An answer nobody may write on, as `fetch` gives one on Node, with two cookies. */
function passedOn(): Response {
	const answer = new Response('from another server', { status: 203, headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['x-from', 'there']] });
	answer.headers.set = () => {
		throw new TypeError('immutable');
	};
	return answer;
}

function honoApp(): Hono {
	const access = createGrantResolver({ source: 'config', grants: {}, defaultRole: null, tenants: false });
	const app = new Hono();
	useNestBodyLimit(app);
	app.use('*', whoIsAsking(null, access));
	app.get('/rows', (c) => c.json(['a row']));
	app.get('/refused', requesterStep(null, access), (c) => c.json(['a row']));
	app.get('/missing', () => {
		throw new NotFoundError('no such row');
	});
	app.get('/crash', () => {
		throw new Error('boom');
	});
	app.get('/nothing', (c) => c.body(null, 204));
	app.get('/own', (c) => {
		c.header('Cache-Control', 'private, max-age=60');
		return c.json(['the same for a minute']);
	});
	app.post('/rows', (c) => c.json(['made'], 201));
	app.get('/passed-on', () => passedOn());
	useNestFallbacks(app);
	return app;
}

const SERVERS: Readonly<Record<string, () => Promise<Served>>> = {
	'Nest on Express': nest(() => new ExpressAdapter()),
	'Nest on Fastify': nest(() => new FastifyAdapter() as unknown as ExpressAdapter),
	Hono: async () => {
		const app = honoApp();
		return { ask: async (path, init) => said(await app.request(path, init)), stop: async () => undefined };
	},
};

describe.each(Object.keys(SERVERS))('%s', (name) => {
	let app: Served;
	beforeAll(async () => {
		app = await SERVERS[name]!();
	});
	afterAll(() => app?.stop());

	it('rows, no rows and a write are kept by nobody', async () => {
		expect(await app.ask('/rows')).toBe('200 no-store');
		expect(await app.ask('/nothing')).toBe('204 no-store');
		expect(await app.ask('/rows', { method: 'POST' })).toBe('201 no-store');
	});

	it('nor is a refusal, a missing row, an unknown route or a crash', async () => {
		expect(await app.ask('/refused')).toBe('401 no-store');
		expect(await app.ask('/missing')).toBe('404 no-store');
		expect(await app.ask('/nowhere')).toBe('404 no-store');
		expect(await app.ask('/crash')).toBe('500 no-store');
	});

	it('nor is the answer to a body that is too large, which comes before any route', async () => {
		// Fastify's own limit is 1 MB.
		const body = JSON.stringify('x'.repeat(name.endsWith('Fastify') ? 1024 * 1024 : BODY_LIMIT_BYTES));
		// A connection of its own: Bun's `fetch` now and then hangs on one that a large body was refused on.
		expect(await app.ask('/rows', { method: 'POST', body, headers: { 'content-type': 'application/json', connection: 'close' } })).toBe('413 no-store');
	});

	it('what the app says itself stands', async () => {
		expect(await app.ask('/own')).toBe('200 private, max-age=60');
	});

	if (name === 'Nest on Express') {
		it("so does what it says of the files it serves, and Express's own word on them", async () => {
			expect(await app.ask('/files/app.js')).toBe('200 public, max-age=3600');
			expect(await app.ask('/plain-files/app.js')).toBe('200 public, max-age=0');
		});
	}
});

it("Hono: an answer passed on from another server keeps its status, its body and each of its cookies", async () => {
	const res = await honoApp().request('/passed-on');
	expect([said(res), res.headers.get('x-from'), await res.text()]).toEqual(['203 no-store', 'there', 'from another server']);
	expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
});
