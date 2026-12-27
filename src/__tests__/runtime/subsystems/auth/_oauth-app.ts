/**
 * What the OAuth connect tests run on (AUTH-1): a real Nest app over HTTP on Express or Fastify, with the real
 * `AuthModule` (its guard and its controller), a stand-in provider, and a browser with a cookie jar.
 *
 * The app answers at a public origin (`https://app.example.test`), which the browser maps to the port the app listens
 * on, so `https`, `http` and a path prefix behave as they do behind a proxy.
 */
import 'reflect-metadata';
import { Global, Module, type CanActivate, type INestApplication, type Provider } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { assertUserInScope } from '../../../../../runtime/base-classes/scope-filters';
import { enterRequest, getTenantId, namesNobody, requireRequester, type RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import { AccessModule } from '../../../../../runtime/nest-access.module';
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

  constructor(readonly slug: string) {}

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
      return url.href;
    },
    exchangeCodeForTokens: async ({ code }: { code: string }) => {
      this.exchanged.push(code);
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
  nest: INestApplication;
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
  /** The app's own global guards: code of its own that runs on the same answer. */
  guards?: CanActivate[];
  /** What a signed-in person may see. By default, their own rows. */
  requesterOf?: (user: string) => RequesterContext;
  /** Runs before either method of the app's sign-in answers: what it looks the user up in. */
  lookUp?: (user: string) => void;
  /** The sign-in has `getCurrentUserId` alone. */
  onlyNamesUsers?: boolean;
  /** What the app's own step gives a request nobody is signed in for: a tenant, from the host say. */
  boundary?: RequesterContext;
  /** The app made its connections `tenant_scoped`, so one can't be saved without a tenant. */
  tenantScoped?: boolean;
}

export async function startOAuthApp(adapter: AdapterName, options: OAuthAppOptions = {}): Promise<OAuthApp> {
  const base = options.base ?? 'https://app.example.test';
  const crm = new StandInProvider('crm');
  const mail = new StandInProvider('mail');
  const saved: ConnectionGrantInput[] = [];
  const savedAs: RequesterContext[] = [];
  const userOf = (req: { headers: { cookie?: string } }) => /(?:^|; )session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
  const requesterOf = options.requesterOf ?? ((userId: string) => ({ userId, organizationId: null }));
  const ports: Provider[] = [
    {
      provide: AUTH_USER_CONTEXT,
      useValue: {
        getCurrentUserId: async (req: never) => (options.lookUp?.(userOf(req)), userOf(req)),
        ...(options.onlyNamesUsers ? {} : { resolveRequester: async (req: never) => (options.lookUp?.(userOf(req)), requesterOf(userOf(req))) }),
      },
    },
    { provide: STRATEGY_REGISTRY, useValue: new Map([crm, mail].map((p) => [p.slug, p.strategy])) },
    {
      provide: AUTH_CONNECTION_GRANT_SINK,
      useValue: {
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
      },
    },
  ];
  @Global()
  @Module({ providers: ports, exports: ports.map((p) => (p as { provide: symbol }).provide) })
  class PortsModule {}
  @Module({
    imports: [
      AccessModule.forRoot({ source: 'config', grants: { member: { 'task.read': ['tenant'] }, system: {} }, defaultRole: 'member', tenants: false, routed: [] }),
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
  nest.useGlobalGuards(...(options.guards ?? []));
  const { boundary } = options;
  // After the boundary `AccessModule` installs: somebody signed in keeps their own tenant.
  if (boundary) {
    nest.use((_req: unknown, _res: unknown, next: () => void) =>
      namesNobody(requireRequester()) ? void enterRequest({ ...requireRequester(), ...boundary }, next) : next(),
    );
  }
  await nest.listen(0, '127.0.0.1');
  const port = (nest.getHttpServer().address() as { port: number }).port;
  return {
    nest,
    crm,
    mail,
    saved,
    savedAs,
    browser: () => new Browser({ origin: new URL(base).origin, port }),
    close: () => nest.close(),
  };
}
