/**
 * What the OAuth connect tests run on (AUTH-1, AUTH-2): a real app over HTTP on each server, a stand-in provider, and a
 * browser with a cookie jar. Express and Fastify are Nest with the real `AuthModule` (its guard and its controller). Hono
 * is put together from the runtime's own parts in the order of the generated `createApp` (`src/emitters/http/index.ts`),
 * with a requester port over the same session cookie.
 *
 * The app answers at a public origin (`https://app.example.test`), which the browser maps to the port the app listens
 * on, so `https`, `http` and a path prefix behave as they do behind a proxy.
 */
import 'reflect-metadata';
import { Global, Module, type CanActivate, type INestApplication, type Provider } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { serve } from '@hono/node-server';
import { Hono, type MiddlewareHandler } from 'hono';
import { connect } from 'node:net';
import { createGrantResolver, type GrantResolverOptions } from '../../../../../runtime/access/grant-resolver';
import { assertUserInScope } from '../../../../../runtime/base-classes/scope-filters';
import { enterRequest, getTenantId, namesNobody, requireRequester, type RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import { AccessModule } from '../../../../../runtime/nest-access.module';
import { connectRoutes } from '../../../../../runtime/http/connect';
import { requesterStep, useAddressCheck, useNestBodyLimit, useNestFallbacks, whoIsAsking } from '../../../../../runtime/http/hono';
import type { RequesterPort } from '../../../../../runtime/requester';
import type { ConnectPorts } from '../../../../../runtime/subsystems/auth/core';
import { oauthCallbackUrl } from '../../../../../runtime/subsystems/auth/runtime/oauth-callback-url';
import {
  AUTH_CONNECTION_GRANT_SINK,
  AUTH_USER_CONTEXT,
  AuthModule,
  MemoryOAuthStateStore,
  STRATEGY_REGISTRY,
  type ConnectionGrantInput,
  type IOAuthStateStore,
  type IProviderStrategy,
} from '../../../../../runtime/subsystems/auth';

/** One row per HTTP adapter Nest ships. */
export const ADAPTERS = {
  Express: () => new ExpressAdapter(),
  Fastify: () => new FastifyAdapter(),
} as const;
export type AdapterName = keyof typeof ADAPTERS;

/** The provider's side: a consent page anybody can approve with their own account, and the token exchange. */
export class StandInProvider {
  /** Every code the app exchanged: empty means the provider was never called. */
  readonly exchanged: string[] = [];
  private readonly accounts = new Map<string, string>();

  constructor(
    readonly slug: string,
    private readonly behaves: Pick<OAuthAppOptions, 'authorizeAlso' | 'exchangeFails'> = {},
  ) {}

  /** `account` approves on the page the app sent the browser to. Returns where the provider sends that browser next. */
  approve(authorizeUrl: string, account: string): string {
    const asked = new URL(authorizeUrl);
    const code = `${this.slug}-code-${this.accounts.size + 1}`;
    this.accounts.set(code, account);
    const back = new URL(asked.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', asked.searchParams.get('state')!);
    return back.href;
  }

  readonly strategy = {
    buildAuthorizeUrl: ({ state, redirectUri }: { state: string; redirectUri: string }) => {
      const url = new URL(`https://${this.slug}.example.test/authorize`);
      url.searchParams.set('state', state);
      url.searchParams.set('redirect_uri', redirectUri);
      // Put on by hand, as a strategy may: nothing has encoded it.
      return url.href + (this.behaves.authorizeAlso ?? '');
    },
    exchangeCodeForTokens: async ({ code }: { code: string }) => {
      this.exchanged.push(code);
      if (this.behaves.exchangeFails) throw new Error('the provider is down');
      return { accessToken: `access token of ${this.accounts.get(code)}` };
    },
  } as unknown as IProviderStrategy;
}

interface StoredCookie {
  name: string;
  value: string;
  host: string;
  path: string;
  secure: boolean;
}

/** A browser: one cookie jar, following the rules that matter here (host, `Path`, `Secure`, `__Host-`, `Max-Age=0`). */
export class Browser {
  cookies: StoredCookie[] = [];

  constructor(private readonly app: { origin: string; port: number }) {}

  /** The app's own sign-in: a session cookie, in place of the one before it. */
  signIn(user: string): this {
    this.signOut();
    this.set({ name: 'session', value: user });
    return this;
  }

  signOut(): void {
    this.cookies = this.cookies.filter((c) => c.name !== 'session');
  }

  set(cookie: Pick<StoredCookie, 'name' | 'value'>): void {
    const { hostname, protocol } = new URL(this.app.origin);
    this.cookies.push({ ...cookie, host: hostname, path: '/', secure: protocol === 'https:' });
  }

  async open(url: string): Promise<Response> {
    const target = new URL(url, this.app.origin);
    if (target.origin !== this.app.origin) throw new Error(`the browser was sent off the site, to ${target.origin}`);
    const sent = this.cookies.filter((c) => this.sends(c, target));
    const res = await fetch(`http://127.0.0.1:${this.app.port}${target.pathname}${target.search}`, {
      redirect: 'manual',
      headers: sent.length ? { cookie: sent.map((c) => `${c.name}=${c.value}`).join('; ') } : {},
    });
    for (const line of res.headers.getSetCookie()) this.store(line, target);
    return res;
  }

  private sends(c: StoredCookie, to: URL): boolean {
    const inPath = to.pathname === c.path || to.pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`);
    return c.host === to.hostname && inPath && (!c.secure || to.protocol === 'https:');
  }

  private store(line: string, from: URL): void {
    const [pair, ...rest] = line.split(';').map((p) => p.trim());
    const at = pair!.indexOf('=');
    const attrs = new Map(rest.map((a) => [a.split('=')[0]!.toLowerCase(), a.split('=')[1] ?? '']));
    const cookie = {
      name: pair!.slice(0, at),
      value: pair!.slice(at + 1),
      host: from.hostname,
      path: attrs.get('path') ?? from.pathname.replace(/\/[^/]*$/, ''),
      secure: attrs.has('secure'),
    };
    if (cookie.secure && from.protocol !== 'https:') return;
    if (cookie.name.startsWith('__Host-') && (!cookie.secure || cookie.path !== '/' || attrs.has('domain'))) return;
    this.cookies = this.cookies.filter((c) => c.name !== cookie.name || c.host !== cookie.host || c.path !== cookie.path);
    if (attrs.get('max-age') !== '0') this.cookies.push(cookie);
  }
}

export interface OAuthApp {
  /** Where the server listens, on 127.0.0.1. */
  port: number;
  crm: StandInProvider;
  mail: StandInProvider;
  /** Every grant the app saved. */
  saved: ConnectionGrantInput[];
  /** Who each of them was saved as. */
  savedAs: RequesterContext[];
  browser(): Browser;
  close(): Promise<void>;
}

export interface OAuthAppOptions {
  /** The public URL a person sees, with the path prefix when there is one. */
  base?: string;
  prefix?: string;
  store?: IOAuthStateStore;
  /** A `Set-Cookie` line that code of the app's own puts on every answer: a guard on Nest, a middleware on Hono. */
  appCookie?: string;
  /** What a signed-in person may see. By default, their own rows. */
  requesterOf?: (user: string) => RequesterContext;
  /** Runs before either method of the app's sign-in answers: what it looks the user up in. */
  lookUp?: (user: string) => void;
  /** The sign-in has `getCurrentUserId` alone. Nest only: a requester port has no such method. */
  onlyNamesUsers?: boolean;
  /** What the app's own step gives a request nobody is signed in for: a tenant, from the host say. */
  boundary?: RequesterContext;
  /** The app made its connections `tenant_scoped`, so one can't be saved without a tenant. */
  tenantScoped?: boolean;
  /** Text the stand-in's strategy puts on its authorize URL, unencoded. */
  authorizeAlso?: string;
  /** The stand-in's exchange of the code for tokens throws. */
  exchangeFails?: boolean;
}

/** What only the Hono app takes. */
export interface HonoAppOptions extends OAuthAppOptions {
  /** The workspace's route prefix (`/w/:workspaceId`), where `connect` answers too. */
  workspacePrefix?: string;
  /** A requester port of the app's own, around the one over the session cookie. */
  requesterPort?: (users: RequesterPort) => RequesterPort;
  /** `HTTP_HOSTS`. */
  hosts?: string;
  /** The connect routes mounted before `whoIsAsking`, where `createApp` must not put them. */
  aboveTheLookUp?: boolean;
  /** Routes the app mounts itself, after the generated ones, as an author mounts them on what `createApp` returns. */
  ownRoutes?: readonly string[];
}

/** The app's access step: the same roles on every server. */
const ACCESS_OPTIONS: GrantResolverOptions = {
  source: 'config',
  grants: { member: { 'task.read': ['tenant'] }, system: {} },
  defaultRole: 'member',
  tenants: false,
};

const sessionOf = (cookie: string | undefined): string => /(?:^|; )session=([^;]+)/.exec(cookie ?? '')?.[1] ?? '';

/** What every server has: the providers, the sink, and what the app's sign-in says of a user. */
function standIns(options: OAuthAppOptions) {
  const base = options.base ?? 'https://app.example.test';
  const crm = new StandInProvider('crm', options);
  const mail = new StandInProvider('mail', options);
  const saved: ConnectionGrantInput[] = [];
  const savedAs: RequesterContext[] = [];
  const strategies = new Map([crm, mail].map((p) => [p.slug, p.strategy]));
  const grantSink = {
    // Refuses whom a connection's repository refuses (USER-1): the rule is its own.
    createOrUpdateFromOAuthGrant: async (grant: ConnectionGrantInput) => {
      assertUserInScope(grant.userId, 'ConnectionRepository');
      if (options.tenantScoped) getTenantId('ConnectionRepository');
      saved.push(grant);
      const { grants, ...requester } = requireRequester();
      // Saved through the access step: what their roles hold is there to ask for.
      if (grants === undefined) throw new Error('the account was saved by somebody whose grants were never resolved');
      savedAs.push(requester);
    },
  };
  const requesterOf = options.requesterOf ?? ((userId: string) => ({ userId, organizationId: null }));
  const listening = (port: number, close: () => Promise<void>): OAuthApp => ({
    port,
    crm,
    mail,
    saved,
    savedAs,
    browser: () => new Browser({ origin: new URL(base).origin, port }),
    close,
  });
  return { base, strategies, grantSink, requesterOf, listening };
}

export async function startNestApp(adapter: AdapterName, options: OAuthAppOptions = {}): Promise<OAuthApp & { nest: INestApplication }> {
  const { base, strategies, grantSink, requesterOf, listening } = standIns(options);
  const userOf = (req: { headers: { cookie?: string } }) => sessionOf(req.headers.cookie);
  const ports: Provider[] = [
    {
      provide: AUTH_USER_CONTEXT,
      useValue: {
        getCurrentUserId: async (req: never) => (options.lookUp?.(userOf(req)), userOf(req)),
        ...(options.onlyNamesUsers ? {} : { resolveRequester: async (req: never) => (options.lookUp?.(userOf(req)), requesterOf(userOf(req))) }),
      },
    },
    { provide: STRATEGY_REGISTRY, useValue: strategies },
    { provide: AUTH_CONNECTION_GRANT_SINK, useValue: grantSink },
  ];
  @Global()
  @Module({ providers: ports, exports: ports.map((p) => (p as { provide: symbol }).provide) })
  class PortsModule {}
  @Module({
    imports: [
      AccessModule.forRoot({ ...ACCESS_OPTIONS, routed: [] }),
      PortsModule,
      AuthModule.forRoot({
        encryptionKey: { useValue: {} } as never,
        oauthStateStore: { useValue: options.store ?? new MemoryOAuthStateStore() } as never,
        enableController: true,
        redirectUriBase: base,
      }),
    ],
  })
  class AppModule {}

  const nest = await NestFactory.create(AppModule, ADAPTERS[adapter]() as ExpressAdapter, {
    logger: false,
    abortOnError: false,
  });
  if (options.prefix) nest.setGlobalPrefix(options.prefix);
  const { appCookie, boundary } = options;
  if (appCookie) {
    const setsACookie: CanActivate = {
      canActivate: (context) => {
        context.switchToHttp().getResponse<{ header(n: string, v: string): void }>().header('Set-Cookie', appCookie);
        return true;
      },
    };
    nest.useGlobalGuards(setsACookie);
  }
  // After the boundary `AccessModule` installs: somebody signed in keeps their own tenant.
  if (boundary) {
    nest.use((_req: unknown, _res: unknown, next: () => void) =>
      namesNobody(requireRequester()) ? void enterRequest({ ...requireRequester(), ...boundary }, next) : next(),
    );
  }
  await nest.listen(0, '127.0.0.1');
  const { port } = nest.getHttpServer().address() as { port: number };
  return { ...listening(port, () => nest.close()), nest };
}

export async function startHonoApp(options: HonoAppOptions = {}): Promise<OAuthApp> {
  const { base, strategies, grantSink, requesterOf, listening } = standIns(options);
  const users: RequesterPort = {
    resolve: async ({ header }) => {
      const user = sessionOf(header('cookie'));
      options.lookUp?.(user);
      return { requester: requesterOf(user) };
    },
  };
  const port = options.requesterPort?.(users) ?? users;
  const access = createGrantResolver(ACCESS_OPTIONS);
  const ports: ConnectPorts = {
    strategies,
    oauthState: options.store ?? new MemoryOAuthStateStore(),
    grantSink,
    access,
    callbackUrl: (provider) => oauthCallbackUrl(base, provider),
  };
  const routes = () => connectRoutes(ports, { prefix: options.workspacePrefix ?? '', step: requesterStep(port, access) });

  const http = new Hono({ strict: false });
  useAddressCheck(http, { settings: { origins: undefined, hosts: options.hosts }, listenOn: '127.0.0.1' });
  useNestBodyLimit(http);
  if (options.aboveTheLookUp) http.route('/', routes());
  http.use('*', whoIsAsking(port, access));
  const { appCookie, boundary } = options;
  // After the look-up: somebody signed in keeps their own tenant.
  if (boundary) {
    const inBoundary: MiddlewareHandler = async (_c, next) => {
      if (!namesNobody(requireRequester())) return next();
      await enterRequest({ ...requireRequester(), ...boundary }, next);
    };
    http.use('*', inBoundary);
  }
  if (appCookie) {
    http.use('*', async (c, next) => {
      c.header('set-cookie', appCookie, { append: true });
      await next();
    });
  }
  if (!options.aboveTheLookUp) http.route('/', routes());
  for (const path of options.ownRoutes ?? []) http.get(path, (c) => c.text(`the app's own ${path}`));
  useNestFallbacks(http);

  // A global prefix is a proxy's, in front of this app: it strips the prefix, and the public base keeps it.
  const under = options.prefix ? `/${options.prefix}` : '';
  const fetch = (request: Request, env: unknown) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${under}/`)) return new Response('not under the prefix', { status: 404 });
    url.pathname = url.pathname.slice(under.length);
    return http.fetch(new Request(url, request), env as never);
  };
  return await new Promise<OAuthApp>((ready) => {
    // `main.ts` lets the adapter put its own `Response` in place of the global one. Here that would reach every other test
    // in this process (a `Bun.serve` then refuses its own answer).
    const server = serve({ fetch: under ? fetch : http.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, (address) =>
      ready(
        listening(address.port, () => {
          (server as { closeAllConnections?: () => void }).closeAllConnections?.();
          return new Promise<void>((closed) => void server.close(() => closed()));
        }),
      ),
    );
  });
}

/** One row per server that has the connect routes. */
export const SERVERS = {
  Express: (options?: OAuthAppOptions) => startNestApp('Express', options),
  Fastify: (options?: OAuthAppOptions) => startNestApp('Fastify', options),
  Hono: (options?: OAuthAppOptions) => startHonoApp(options),
} as const satisfies Record<string, (options?: OAuthAppOptions) => Promise<OAuthApp>>;
export type ServerName = keyof typeof SERVERS;

export interface RawAnswer {
  status: number;
  /** Each header line as the server wrote it, its name in lower case. */
  headers: [string, string][];
  body: string;
}

/** A request written by hand, so that what a browser or a proxy may send is what arrives: two `Cookie` lines, any `Host`. */
export function rawRequest(port: number, target: string, lines: readonly string[], { method = 'GET', body = '' } = {}): Promise<RawAnswer> {
  return new Promise((done, failed) => {
    let text = '';
    const socket = connect(port, '127.0.0.1');
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => (text += String(chunk)));
    socket.on('error', failed);
    socket.on('close', () => {
      const end = text.indexOf('\r\n\r\n');
      const [first, ...rest] = text.slice(0, end).split('\r\n');
      const headers = rest.map((line): [string, string] => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]);
      let answer = text.slice(end + 4);
      if (headers.some(([name, value]) => name === 'transfer-encoding' && value === 'chunked')) {
        let whole = '';
        for (let at = 0, size; (size = parseInt(answer.slice(at), 16)) > 0; at = answer.indexOf('\r\n', at) + 2 + size + 2) {
          whole += answer.slice(answer.indexOf('\r\n', at) + 2, answer.indexOf('\r\n', at) + 2 + size);
        }
        answer = whole;
      }
      done({ status: Number(first!.split(' ')[1]), headers, body: answer });
    });
    const length = method === 'GET' || method === 'HEAD' ? [] : [`content-length: ${Buffer.byteLength(body)}`];
    socket.write(`${method} ${target} HTTP/1.1\r\n${[...lines, ...length, 'connection: close'].join('\r\n')}\r\n\r\n${body}`);
  });
}

export const headerOf = (answer: RawAnswer, name: string): string | undefined => answer.headers.find(([n]) => n === name)?.[1];
