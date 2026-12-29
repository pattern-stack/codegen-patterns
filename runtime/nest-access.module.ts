/**
 * Who is asking, on Nest (ACCESS-2a, ACCESS-2b-2): the step that turns a requester's roles into its grants, and the boundary
 * that enters every request as somebody, or as `NOBODY`. Global, and listed in `GENERATED_MODULES` over
 * `<generated>/permissions.ts`, so nothing imports it and no line of `main.ts` can forget it:
 *
 * ```typescript
 * constructor(@Inject(ACCESS) private readonly access: GrantResolver) {}
 * ```
 *
 * Asking for a permission needs no injection: `new Access<Permission>()` reads the requester.
 */
import { Inject, Module, Scope, type DynamicModule, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { HttpAdapterHost, ModuleRef } from '@nestjs/core';
import { createGrantResolver, type GrantResolver, type GrantResolverOptions } from './access/grant-resolver';
import { enterRequest, namesNobody, NOBODY, tryGetRequester, withNoRequester, type RequesterContext } from './base-classes/tenant-context';
import { ACCESS, AUTH_USER_CONTEXT, REQUESTER_OF } from './constants/tokens';
import { statusOf } from './errors';
import { createLogger } from './logger';
import { nobodyCanSignIn, refuseToServeNobody, signedIn, withoutCredentials, type Served, type SignInWords } from './requester';
import type { IUserContext } from './user-context';
import { crashLine } from './database-steps';

const logger = createLogger('requester');

/** Who a request is from, with their grants, or `NOBODY`: `REQUESTER_OF`. */
export type RequesterOf = (request: unknown) => Promise<RequesterContext>;

/** The app's sign-in, or null when none is bound. `neverAsked` says why the one that is bound can't be. */
interface BoundSignIn {
  readonly users: IUserContext | null;
  readonly neverAsked?: string;
}
/** Looked up when it is first asked for: AppModule's providers come last. */
type FindSignIn = () => BoundSignIn;
const FIND_SIGN_IN = Symbol.for('@pattern-stack/codegen.access.find-sign-in');

/** What the app serves that needs somebody signed in, as `GENERATED_MODULES` says it. */
const SERVED = Symbol.for('@pattern-stack/codegen.access.served');

const SIGN_IN_WORDS: SignInWords = {
  bind: "Bind an IUserContext under AUTH_USER_CONTEXT in AppModule's providers. A middleware of your own is not one: let the IUserContext read the same session or token.",
  open: "bind one whose resolveRequester answers { roles: ['public'] }",
};

function lookUpSignIn(moduleRef: ModuleRef): BoundSignIn {
  try {
    // Asked first: for one that injects something request-scoped, `get` answers an object whose constructor never ran.
    const { scope = Scope.DEFAULT } = moduleRef.introspect(AUTH_USER_CONTEXT);
    if (scope === Scope.DEFAULT) return { users: moduleRef.get<IUserContext>(AUTH_USER_CONTEXT, { strict: false }) ?? null };
    const neverAsked =
      `The IUserContext bound under AUTH_USER_CONTEXT is ${scope === Scope.TRANSIENT ? 'transient' : 'request-scoped, or injects something that is'}, ` +
      'so Nest keeps no instance of it that the app could ask. Bind it as an ordinary singleton, and read what it needs from the request it is handed.';
    return { users: null, neverAsked };
  } catch (err) {
    // Nest throws for an unbound token. Matched by name: a package-mode app may hold a second copy of the class (ADR-037).
    if (!(err instanceof Error) || err.constructor.name !== 'UnknownElementException') throw err;
    return { users: null };
  }
}

function findSignIn(moduleRef: ModuleRef): FindSignIn {
  let found: BoundSignIn | undefined;
  return () => (found ??= lookUpSignIn(moduleRef));
}

/** Told what a sign-in threw, which means nobody signed the request. */
type Failed = (err: unknown) => void;

/** Says it once for a request, unless it is a 401: else an outage would look like everybody signing out. */
const logFailure: Failed = (err) => {
  if (statusOf(err) === 401) return;
  logger.warn(crashLine('the IUserContext threw, so the request is from nobody. For a request nobody signed, let it throw a 401 or name no user', err));
};

/** What the sign-in says of a request. One that throws means nobody. */
async function askSignIn(signIn: IUserContext, request: unknown, failed: Failed): Promise<RequesterContext> {
  return await withoutCredentials(async () => {
    if (signIn.resolveRequester) return (await signIn.resolveRequester(request)) ?? NOBODY;
    return { userId: await signIn.getCurrentUserId(request), organizationId: null };
  }).catch((err: unknown) => {
    failed(err);
    return NOBODY;
  });
}

/** The one function that says who a request is from: the boundary's, and `REQUESTER_OF`. */
function createRequesterOf(access: GrantResolver, find: FindSignIn): (request: unknown, failed?: Failed) => Promise<RequesterContext> {
  return async (request, failed = logFailure) => {
    const { users, neverAsked } = find();
    // Only without a server: one that serves has refused to start.
    if (neverAsked) throw new Error(neverAsked);
    if (users === null) return NOBODY;
    const requester = await signedIn(access, () => askSignIn(users, request, failed));
    // A tenant nobody came with is not theirs: it is the app's to give, in a step of its own.
    return namesNobody(requester) ? NOBODY : requester;
  };
}

/** Who the sign-in said each request is from, as the object the context held. */
const SIGNED_IN = new WeakMap<object, RequesterContext>();

/** Runs the rest of `request` as who the sign-in says it is from. */
function enterAsSignedIn(request: object, requester: RequesterContext, next: Next): Promise<void> {
  return enterRequest(requester, () => {
    SIGNED_IN.set(request, tryGetRequester()!);
    next();
  });
}

/**
 * Whether `request` runs as who the sign-in said, so that asking `REQUESTER_OF` again says who it is from by now. Not so when a step
 * of the app's own has entered somebody since: the sign-in alone would name somebody else, or the same person in no tenant.
 */
export const isWhoTheSignInSaid = (request: object): boolean => SIGNED_IN.has(request) && SIGNED_IN.get(request) === tryGetRequester();

type Next = (err?: unknown) => void;
/** A request and its response, as far as Express's and Fastify's middleware agree. */
type AnyRequest = { readonly url?: string; readonly headers?: { cookie?: string }; readonly rawHeaders?: readonly string[] };
type AnyResponse = {
  once(event: 'close', told: () => void): unknown;
  readonly headersSent: boolean;
  hasHeader(name: string): boolean;
  setHeader(name: string, value: string): unknown;
  writeHead(...args: unknown[]): unknown;
};
type Step = (request: AnyRequest, response: AnyResponse, next: Next) => void;

/**
 * A request's cookies may come on more than one line (HTTP/2 and some proxies split them). Node joins the lines; Bun's
 * `node:http` keeps the last alone, so a session on another would be lost, and whoever it names not seen. Joined here, before
 * the sign-in or anything else reads them.
 */
function joinCookieLines({ headers, rawHeaders }: AnyRequest): void {
  if (!headers || !rawHeaders) return;
  const lines = rawHeaders.filter((_, i) => i % 2 === 1 && rawHeaders[i - 1]!.toLowerCase() === 'cookie');
  if (lines.length > 1) headers.cookie = lines.join('; ');
}

/**
 * Nothing keeps an answer: what it says depends on who asked, and a browser's Back button would show it to whoever is signed in
 * by then. Said as the answer goes out, a refusal and a crash included, and only where nothing else has said it: a
 * `cache-control` of the app's own, or of the files it serves (`express.static`), stands. Set any earlier, those would find ours
 * and leave out their own.
 */
function keepNoAnswer(response: AnyResponse): void {
  const writeHead = response.writeHead;
  response.writeHead = function (this: AnyResponse, ...args) {
    // A header handed to `writeHead` itself goes over one that is set.
    if (!this.headersSent && !this.hasHeader('cache-control')) this.setHeader('cache-control', 'no-store');
    return writeHead.apply(this, args);
  };
}

/**
 * Enters each request as who it is from, for all that comes after: the guards, the handler, the exception filter.
 *
 * Two steps, because a sign-in may read what a middleware of the app's puts on the request, a session or parsed cookies.
 * `first` comes before any line of `main.ts`, so a handler mounted there has a requester. `again` comes before the
 * guards, and asks a second time for a request that is still from nobody. It finds a session set up in `main.ts` or in AppModule's
 * own `configure()`. From another module it comes too late: Nest runs modules' middleware by how deep each is imported, then by
 * import order, and has no hook between theirs and the routes.
 */
function requestBoundary(requesterOf: ReturnType<typeof createRequesterOf>): { first: Step; again: Step } {
  /** The requests the sign-in found nobody for, each with what it threw. */
  const foundNobody = new WeakMap<AnyRequest, unknown[]>();
  let warned = false;
  return {
    first: (request, response, next) => {
      joinCookieLines(request);
      keepNoAnswer(response);
      if (!warned && tryGetRequester()) {
        warned = true;
        logger.warn(
          "a request arrived with a requester already set, and it was dropped. Either app.listen() was called inside one, or something starts requests " +
            "inside another's context. A step of the app's own that sets one belongs in main.ts, after NestFactory.create. " +
            'Said once, however many requests it happens to.',
        );
      }
      const threw: unknown[] = [];
      // Entered fresh either way: nothing of the context the request started in is left.
      void requesterOf(request, (err) => threw.push(err)).then(
        (requester) => {
          if (namesNobody(requester)) {
            foundNobody.set(request, threw);
            // Not said yet: a sign-in that reads a session throws here for everybody. Said when the request ends without a
            // second answer, because a handler mounted in `main.ts` answered it.
            if (threw.length) response.once('close', () => foundNobody.get(request)?.forEach(logFailure));
          }
          return withNoRequester(() => enterAsSignedIn(request, requester, next));
        },
        (err: unknown) => withNoRequester(() => enterRequest(NOBODY, () => next(err))),
      );
    },
    again: (request, _response, next) => {
      const now = tryGetRequester();
      const ask = foundNobody.has(request);
      foundNobody.delete(request);
      // A step of the app's own may have said who it is by now: that stands.
      if (!ask || (now !== undefined && !namesNobody(now))) return next();
      void requesterOf(request).then(
        // Whole, and never over what is there: a step in between may have given nobody its host's tenant, which is not this
        // person's. And nobody keeps it, for a public route.
        (requester) => (namesNobody(requester) ? next() : enterAsSignedIn(request, requester, next)),
        next,
      );
    },
  };
}

@Module({})
export class AccessModule implements NestModule {
  private installed = false;
  private readonly boundary: ReturnType<typeof requestBoundary>;

  constructor(
    @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
    @Inject(REQUESTER_OF) requesterOf: RequesterOf,
    @Inject(FIND_SIGN_IN) private readonly signIn: FindSignIn,
    @Inject(SERVED) private readonly served: Served,
  ) {
    this.boundary = requestBoundary(requesterOf);
    // Now, inside NestFactory.create: a handler the author mounts in main.ts after it (a webhook, a tRPC router) comes
    // after the boundary. A middleware of this module's would come after that handler.
    this.install();
  }

  /**
   * Nest calls this for a server alone, before any `onModuleInit`: a worker or a script (`createApplicationContext`) has no routes
   * and starts without a sign-in, and an app that is refused has started nothing.
   */
  configure(consumer: MiddlewareConsumer): void {
    const { users, neverAsked } = this.signIn();
    // Whatever is served: who binds one wants it asked, and the app's own guarded routes would be a 401 to everybody.
    if (neverAsked) throw nobodyCanSignIn(this.served, { bind: neverAsked });
    refuseToServeNobody(users !== null, this.served, SIGN_IN_WORDS);
    // A testing module gets its server after its modules are made, so there the first step is installed here.
    this.install();
    // Nest's own middleware, not the adapter's: it also comes after what AppModule's own `configure()` adds.
    consumer.apply(this.boundary.again).forRoutes('*');
  }

  private install(): void {
    // None in a worker or a script (`createApplicationContext`), and none yet in a testing module.
    const adapter = this.host.httpAdapter;
    if (this.installed || !adapter) return;
    this.installed = true;
    adapter.use(this.boundary.first);
  }

  /** `routed` and `feeds`: what the app gives over HTTP that needs somebody. With either and no sign-in, it doesn't start. */
  static forRoot({ routed, feeds, ...options }: GrantResolverOptions & Served): DynamicModule {
    return {
      module: AccessModule,
      global: true,
      providers: [
        { provide: ACCESS, useFactory: () => createGrantResolver(options) },
        { provide: SERVED, useValue: { routed, feeds } satisfies Served },
        { provide: FIND_SIGN_IN, useFactory: findSignIn, inject: [ModuleRef] },
        { provide: REQUESTER_OF, useFactory: createRequesterOf, inject: [ACCESS, FIND_SIGN_IN] },
      ],
      exports: [ACCESS, REQUESTER_OF],
    };
  }
}
