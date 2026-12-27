/**
 * Somebody connects a provider in a package-mode app, and the auth-integrations starter saves the account.
 *
 * `run-smoke-subsystems.ts`' package leg copies this into the project's `src/`, type-checks it there and runs it. So its
 * imports resolve as the app's own do. It runs the project's AppModule, with what every app brings itself: who is
 * signed in, and a provider. The smoke has no Postgres, so the rows are a stand-in for the generated repository's.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  AUTH_USER_CONTEXT,
  ENCRYPTION_KEY,
  installRequesterContext,
  STRATEGY_REGISTRY,
  type IEncryptionKey,
  type IProviderStrategy,
  type IUserContext,
} from '@pattern-stack/codegen/subsystems';
import { AppModule } from './app.module';
import type { Connection } from './modules/connections/connection.entity';
import { ConnectionRepository } from './modules/connections/connection.repository';

/** Whoever sends an Authorization header is signed in. */
const userContext: IUserContext = {
  getCurrentUserId: async (req) =>
    (req as { headers: Record<string, string | undefined> }).headers.authorization ? 'user-1' : '',
};

/** A provider that approves whoever opens its link. */
const provider = {
  buildAuthorizeUrl: ({ state }: { state: string }) => `https://provider.example.test/authorize?state=${state}`,
  exchangeCodeForTokens: async ({ code }: { code: string }) => ({ accessToken: `token for ${code}` }),
} as unknown as IProviderStrategy;

@Global()
@Module({
  providers: [
    { provide: AUTH_USER_CONTEXT, useValue: userContext },
    { provide: STRATEGY_REGISTRY, useValue: new Map([['probe', provider]]) },
  ],
  exports: [AUTH_USER_CONTEXT, STRATEGY_REGISTRY],
})
class AppPortsModule {}

@Module({ imports: [AppPortsModule, AppModule] })
class ProbeModule {}

const app = await NestFactory.create(ProbeModule, { logger: ['error'], abortOnError: false });
installRequesterContext(app);

const saved: Partial<Connection>[] = [];
const rows = app.get(ConnectionRepository, { strict: false });
rows.findByUserIdAndProvider = async () => null;
rows.create = async (row) => {
  saved.push(row as Partial<Connection>);
  return row as Connection;
};

await app.listen(0, '127.0.0.1');
const auth = `${await app.getUrl()}/auth/probe`;
const get = (url: string, headers: Record<string, string> = {}) => fetch(url, { redirect: 'manual', headers });

const nobody = await get(`${auth}/connect`);
const connect = await get(`${auth}/connect`, { authorization: 'somebody' });
const state = new URL(connect.headers.get('location') ?? 'http://none').searchParams.get('state');
const cookie = connect.headers.getSetCookie()[0]?.split(';')[0] ?? '';
const callback = await get(`${auth}/callback?code=c1&state=${state}`, { cookie });

const seen = {
  nobody: nobody.status,
  connect: connect.status,
  callback: callback.status,
  saved: await Promise.all(
    saved.map(async (row) => ({
      userId: row.userId,
      provider: row.provider,
      token: await app.get<IEncryptionKey>(ENCRYPTION_KEY).decrypt(row.accessTokenEncrypted ?? ''),
    })),
  ),
};
await app.close();
const expected = {
  nobody: 401,
  connect: 302,
  callback: 302,
  saved: [{ userId: 'user-1', provider: 'probe', token: 'token for c1' }],
};
if (JSON.stringify(seen) !== JSON.stringify(expected)) {
  console.error(`an OAuth connect through the starter: expected ${JSON.stringify(expected)}, got ${JSON.stringify(seen)}`);
  process.exit(1);
}
console.log('a connect is saved by the starter, encrypted, for whoever started it; nobody gets a 401');
process.exit(0);
