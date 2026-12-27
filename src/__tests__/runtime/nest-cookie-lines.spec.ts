/**
 * A request's cookies may come on more than one `Cookie` line: HTTP/2 splits them, and some proxies hand them on split. Node
 * joins the lines. Bun's `node:http` keeps the last alone, so on Nest the request's boundary joins them, before the app's
 * sign-in or anything else reads them (`joinCookieLines`, `nest-access.module.ts`).
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { connect } from 'node:net';
import { Controller, Get, Module, Req, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FastifyAdapter } from '@nestjs/platform-fastify';

import { tryGetRequester } from '../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT } from '../../../runtime/constants/tokens';
import { AccessModule } from '../../../runtime/nest-access.module';
import type { IUserContext } from '../../../runtime/user-context';

type WithCookies = { headers: { cookie?: string } };

/** An app's own sign-in: whoever its session cookie names. */
const signIn: IUserContext = {
	getCurrentUserId: async (request) => /(?:^|; )session=(\w+)/.exec((request as WithCookies).headers.cookie ?? '')?.[1] ?? '',
};

@Controller()
class WhoController {
	@Get('who')
	who(@Req() request: WithCookies): unknown {
		return { signedIn: tryGetRequester()?.userId ?? null, cookie: request.headers.cookie ?? null };
	}
}

@Module({
	imports: [AccessModule.forRoot({ source: 'config', grants: {}, defaultRole: null, tenants: false, routed: [] })],
	controllers: [WhoController],
	providers: [{ provide: AUTH_USER_CONTEXT, useValue: signIn }],
})
class AppModule {}

/** Sent by hand: `fetch` joins the lines itself. */
function ask(port: number, lines: readonly string[]): Promise<unknown> {
	return new Promise((answered, failed) => {
		let text = '';
		const socket = connect(port, '127.0.0.1', () => socket.write(['GET /who HTTP/1.1', `host: 127.0.0.1:${port}`, 'connection: close', ...lines, '', ''].join('\r\n')));
		socket.on('data', (chunk) => (text += String(chunk)));
		socket.on('error', failed);
		socket.on('end', () => {
			const body = /\{.*\}/s.exec(text)?.[0];
			if (body) answered(JSON.parse(body));
			else failed(new Error(text));
		});
	});
}

const ADAPTERS = { Express: () => new ExpressAdapter(), Fastify: () => new FastifyAdapter() } as const;

for (const name of Object.keys(ADAPTERS) as (keyof typeof ADAPTERS)[]) {
	describe(`${name}: a request with its cookies on several lines`, () => {
		let app: INestApplication;
		let port: number;
		beforeAll(async () => {
			app = await NestFactory.create(AppModule, ADAPTERS[name]() as ExpressAdapter, { logger: false, abortOnError: false });
			await app.listen(0, '127.0.0.1');
			port = (app.getHttpServer().address() as { port: number }).port;
		});
		afterAll(() => app?.close());

		it('is from whoever the session names, whichever line it is on', async () => {
			expect(await ask(port, ['cookie: session=ann', 'cookie: theme=dark'])).toEqual({ signedIn: 'ann', cookie: 'session=ann; theme=dark' });
			expect(await ask(port, ['cookie: theme=dark', 'cookie: session=ann'])).toEqual({ signedIn: 'ann', cookie: 'theme=dark; session=ann' });
			// However a proxy writes the name, and with another header between the two.
			expect(await ask(port, ['Cookie: session=ann', 'accept: */*', 'COOKIE: theme=dark; lang=en'])).toEqual({ signedIn: 'ann', cookie: 'session=ann; theme=dark; lang=en' });
		});

		it('on one line, or with none, is as it was', async () => {
			expect(await ask(port, ['cookie: session=ann; theme=dark'])).toEqual({ signedIn: 'ann', cookie: 'session=ann; theme=dark' });
			expect(await ask(port, [])).toEqual({ signedIn: null, cookie: null });
		});
	});
}
