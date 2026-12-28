/**
 * Whether an app starts, by what it serves and whether anybody could sign in (ACCESS-2c-2, gate 10): on Nest a real server over
 * `AccessModule`, on Hono the check `createApp` makes first. An older service without `requireRead`, and a base that replaces a read,
 * are refused in `runtime/older-generated-code.test.ts`, `access/not-generated-again.spec.ts` and `base-classes/read-api-sql.spec.ts`.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Inject, Injectable, Module, Scope, UseGuards, type Provider } from '@nestjs/common';
import { NestFactory, REQUEST } from '@nestjs/core';
import type { ExpressAdapter } from '@nestjs/platform-express';

import { Access } from '../../../runtime/access/access';
import { TENANT_LEVEL } from '../../../runtime/access/names';
import { AUTH_USER_CONTEXT, REQUESTER_OF } from '../../../runtime/constants/tokens';
import { assertSignIn } from '../../../runtime/http/hono';
import { AccessModule, type RequesterOf } from '../../../runtime/nest-access.module';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';
import { SignedInGuard } from '../../../runtime/nest-signed-in.guard';
import type { IUserContext } from '../../../runtime/user-context';
import { ADAPTERS, type AdapterName } from './subsystems/auth/_oauth-app';

const NOTES = { source: 'config', grants: { public: { 'note.read': [TENANT_LEVEL] } }, defaultRole: null, tenants: false, routed: ['note'] } as const;
const PUBLIC: IUserContext = { getCurrentUserId: async () => '', resolveRequester: async () => ({ roles: ['public'] }) };

let initialized = 0;
@UseGuards(SignedInGuard)
@Controller('notes')
class NotesController {
	onModuleInit() {
		initialized++;
	}
	@Get() read() {
		new Access<string>().require('note.read');
		return ['a note'];
	}
	@Get('delete') remove() {
		new Access<string>().require('note.delete');
	}
}

type ServedApp = Parameters<typeof AccessModule.forRoot>[0];
/** A sign-in as it is, or bound the author's own way: a list of providers. */
type SignIn = IUserContext | Provider[];

function appModule(served: ServedApp, signIn: SignIn = []) {
	@Module({
		imports: [KnownErrorsModule, AccessModule.forRoot(served)],
		controllers: [NotesController],
		providers: Array.isArray(signIn) ? signIn : [{ provide: AUTH_USER_CONTEXT, useValue: signIn }],
	})
	class AppModule {}
	return AppModule;
}
const make = (served: ServedApp, signIn?: SignIn, adapter: AdapterName = 'Express') =>
	NestFactory.create(appModule(served, signIn), ADAPTERS[adapter]() as ExpressAdapter, { logger: false, abortOnError: false });

describe('Nest', () => {
	it('refuses with a routed entity and no sign-in, before anything has started, and says both ways out', async () => {
		const app = await make(NOTES);
		initialized = 0;
		const refused = await app.listen(0, '127.0.0.1').then(() => 'it listens', (err: Error) => err.message);
		expect(refused).toMatch(/^nobody can sign in to this app, so every route of note would answer 401\. Bind an IUserContext under AUTH_USER_CONTEXT/);
		expect(refused).toContain('A middleware of your own is not one: let the IUserContext read the same session or token.');
		expect(refused).toContain("resolveRequester answers { roles: ['public'] }");
		expect(initialized).toBe(0);
		await app.close();
	});

	it('refuses over live feeds alone', async () => {
		const app = await make({ ...NOTES, routed: [], feeds: ['notes'] });
		const refused = await app.init().then(() => 'it starts', (err: Error) => err.message);
		expect(refused).toContain('every live feed (notes) would answer 401. Bind an IUserContext under AUTH_USER_CONTEXT');
		// A role for strangers opens no feed: it is no person.
		expect(refused).not.toContain('Is it for everybody?');
		expect(refused).not.toContain('public');
		await app.close();
	});

	it('starts with no sign-in when nothing needs one, and when it serves nothing: a worker, a script', async () => {
		const open = await make({ ...NOTES, routed: [] });
		await open.init();
		await open.close();
		const worker = await NestFactory.createApplicationContext(appModule(NOTES), { logger: false, abortOnError: false });
		await worker.close();
	});

	it('an app for everybody starts, and gives a stranger what its role may do and no more', async () => {
		const app = await make(NOTES, PUBLIC);
		await app.listen(0, '127.0.0.1');
		const { port } = app.getHttpServer().address() as AddressInfo;
		const ask = async (path: string) => {
			const answer = await fetch(`http://127.0.0.1:${port}/${path}`);
			return [answer.status, await answer.json()];
		};
		expect(await ask('notes')).toEqual([200, ['a note']]);
		expect(await ask('notes/delete')).toMatchObject([403, { code: 'not_granted', permission: 'note.delete' }]);
		await app.close();
	});
});

/** What a sign-in may lean on. */
@Injectable()
class Sessions {
	readonly users: Record<string, string> = { 'Bearer ann': 'ann' };
}
type WithHeaders = { headers: { authorization?: string } };
/** Reads the request it is handed: what the start-up error asks for. */
@Injectable()
class SessionSignIn implements IUserContext {
	constructor(@Inject(Sessions) private readonly sessions: Sessions) {}
	getCurrentUserId = async (req: unknown) => this.sessions.users[(req as WithHeaders).headers.authorization ?? ''] ?? '';
	resolveRequester = async (req: unknown) => {
		const userId = await this.getCurrentUserId(req);
		return userId ? { userId, roles: ['public'] } : {};
	};
}
/** Reads the request Nest injects. Nest never constructs it, so there is none, and written with `?.` it says so nowhere. */
@Injectable()
class InjectedRequestSignIn implements IUserContext {
	constructor(@Inject(REQUEST) private readonly request: WithHeaders) {}
	getCurrentUserId = async () => 'ann';
	async resolveRequester() {
		return { userId: this?.request?.headers?.authorization ?? '' };
	}
}
/** One step further away: what it injects is what injects the request. */
@Injectable()
class PerRequestSessions {
	constructor(@Inject(REQUEST) readonly request: WithHeaders) {}
}
@Injectable()
class IndirectSignIn implements IUserContext {
	constructor(@Inject(PerRequestSessions) private readonly sessions: PerRequestSessions) {}
	async getCurrentUserId() {
		return this.sessions?.request?.headers?.authorization ?? '';
	}
}

const REQUEST_SCOPED = 'is request-scoped, or injects something that is, so Nest keeps no instance of it that the app could ask.';
const NEVER_ASKED: [string, Provider[], string][] = [
	['injects the request', [{ provide: AUTH_USER_CONTEXT, useClass: InjectedRequestSignIn }], REQUEST_SCOPED],
	['injects something that injects the request', [PerRequestSessions, { provide: AUTH_USER_CONTEXT, useClass: IndirectSignIn }], REQUEST_SCOPED],
	['is made by a factory that injects the request', [{ provide: AUTH_USER_CONTEXT, useFactory: () => PUBLIC, inject: [REQUEST] }], REQUEST_SCOPED],
	['is request-scoped itself', [Sessions, { provide: AUTH_USER_CONTEXT, useClass: SessionSignIn, scope: Scope.REQUEST }], REQUEST_SCOPED],
	['is transient', [Sessions, { provide: AUTH_USER_CONTEXT, useClass: SessionSignIn, scope: Scope.TRANSIENT }], 'is transient, so Nest keeps no instance of it that the app could ask.'],
];

for (const adapter of Object.keys(ADAPTERS) as AdapterName[]) {
	describe(`Nest on ${adapter}: a sign-in it could never ask`, () => {
		for (const [what, signIn, why] of NEVER_ASKED) {
			for (const [served, nobody] of [
				[NOTES, 'nobody can sign in to this app, so every route of note would answer 401.'],
				[{ ...NOTES, routed: [] }, 'nobody can sign in to this app.'],
			] as const) {
				it(`one that ${what}: the app doesn't start, and says why and what to do${served.routed.length ? '' : ', where nothing generated is served'}`, async () => {
					const app = await make(served, signIn, adapter);
					initialized = 0;
					const refused = await app.listen(0, '127.0.0.1').then(() => 'it listens', (err: Error) => err.message);
					expect(refused).toStartWith(
						`${nobody} The IUserContext bound under AUTH_USER_CONTEXT ${why} ` +
							'Bind it as an ordinary singleton, and read what it needs from the request it is handed. Examples',
					);
					// One is bound, so neither how to bind one nor a role for strangers is what is missing.
					expect(refused).not.toMatch(/Bind an IUserContext|Is it for everybody/);
					expect(initialized).toBe(0);
					await app.close();
				});
			}

			it(`one that ${what}, in a worker: it starts, and asking who a request is from throws why`, async () => {
				const worker = await NestFactory.createApplicationContext(appModule(NOTES, signIn), { logger: false, abortOnError: false });
				const requesterOf = worker.get<RequesterOf>(REQUESTER_OF, { strict: false });
				await expect(requesterOf({ headers: { authorization: 'Bearer ann' } })).rejects.toThrow(`AUTH_USER_CONTEXT ${why}`);
				await worker.close();
			});
		}

		it('an ordinary one starts and answers, with an ordinary dependency and with a transient one', async () => {
			for (const scope of [Scope.DEFAULT, Scope.TRANSIENT]) {
				const app = await make(NOTES, [{ provide: Sessions, useClass: Sessions, scope }, { provide: AUTH_USER_CONTEXT, useClass: SessionSignIn }], adapter);
				await app.listen(0, '127.0.0.1');
				const { port } = app.getHttpServer().address() as AddressInfo;
				const ask = async (authorization: string) => (await fetch(`http://127.0.0.1:${port}/notes`, { headers: { authorization } })).status;
				expect([scope, await ask('Bearer ann'), await ask('Bearer bob')]).toEqual([scope, 200, 401]);
				await app.close();
			}
		});
	});
}

describe('Hono', () => {
	const port = { resolve: async () => ({ requester: { roles: ['public'] } }) };
	it('refuses with a routed entity, or a live feed, and no port, and says both ways out', () => {
		expect(() => assertSignIn(undefined, { routed: ['account', 'contact', 'note'] })).toThrow(
			/every route of account, contact and note would answer 401\. Pass your sign-in, createApp\(app, \{ listenOn, requester \}\)[^]*A middleware of your own is not one[^]*roles: \['public'\]/,
		);
		expect(() => assertSignIn(undefined, { routed: ['note'], feeds: ['notes'] })).toThrow(/every route of note and every live feed \(notes\) would answer 401\.[^]*Is it for everybody\?/);
	});
	it("over live feeds alone it doesn't offer a role for strangers, which opens none", () => {
		const refused = () => assertSignIn(undefined, { routed: [], feeds: ['notes'] });
		expect(refused).toThrow(/every live feed \(notes\) would answer 401\. Pass your sign-in/);
		expect(refused).not.toThrow(/everybody|public/);
	});
  it('refuses an app whose only route that needs somebody connects accounts, and says so (AUTH-2)', () => {
    const refused = () => assertSignIn(undefined, { routed: [], connect: true });
    expect(refused).toThrow(/^nobody can sign in to this app, so connecting an account would answer 401\. Pass your sign-in/);
    expect(refused).not.toThrow(/everybody|public/);
    expect(() => assertSignIn(undefined, { routed: ['note'], connect: true })).toThrow(/every route of note and connecting an account would answer 401/);
    expect(() => assertSignIn(undefined, { routed: ['note'], feeds: ['notes'], connect: true })).toThrow(
      /so every route of note, every live feed \(notes\) and connecting an account would answer 401/,
    );
    assertSignIn(port, { routed: [], connect: true });
  });
	it('starts with no port when nothing needs one, and with any port', () => {
		assertSignIn(undefined, { routed: [], feeds: [] });
		assertSignIn(port, { routed: ['note'], feeds: ['notes'] });
	});
	it('names three of many, and how many more', () => {
		expect(() => assertSignIn(undefined, { routed: ['a', 'b', 'c', 'd', 'e'] })).toThrow('every route of a, b, c and 2 more would');
	});
});
