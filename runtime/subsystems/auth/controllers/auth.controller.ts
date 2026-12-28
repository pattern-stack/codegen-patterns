/**
 * AuthController — provider-agnostic OAuth2 connect/callback dance.
 *
 * Mounts two routes:
 *   - `GET /auth/:provider/connect?redirect=/path` — starts the connect,
 *     builds the provider's authorize-url, 302-redirects the browser there.
 *   - `GET /auth/:provider/callback?code=...&state=...` — finishes the connect,
 *     exchanges the code for tokens, hands them to the grant sink, then
 *     302-redirects to the post-connect path.
 *
 * Only the browser that started a connect can finish it (AUTH-1): `connect`
 * gives it a cookie, and `callback` refuses any other browser, and anybody else
 * signed in by then, before the provider is called. What both routes do is `../runtime/connect-account.ts`, which
 * a Hono app's routes call too; this file reads the request, puts the cookies on the response and redirects.
 *
 * Hexagonal seams:
 *   - `STRATEGY_REGISTRY` (ReadonlyMap<slug, IProviderStrategy>) — dispatch.
 *     Concrete per-provider strategies live consumer-side and contribute
 *     entries via a `useFactory` in the consumer's app module.
 *   - `OAUTH_STATE_STORE` (IOAuthStateStore) — the state between the two routes.
 *   - `AUTH_CONNECTION_GRANT_SINK` (IConnectionGrantSink) — persists the
 *     freshly-minted grant. Adapter lives consumer-side (e.g. the
 *     auth-integrations starter from #285).
 *   - `ACCESS` (GrantResolver) — runs the save as the person who started the
 *     connect. The generated `AccessModule` provides it to every module.
 *
 * Who is asking is the request's requester, which the boundary has looked up already
 * (`nest-access.module.ts`), so the app's sign-in is not a port of this file.
 *
 * The controller never imports `ConnectionsService` or any other concrete
 * consumer type — it goes through ports only.
 */
import {
  Controller,
  Get,
  Inject,
  Param,
  Query,
  Req,
  Res,
  HttpException,
  HttpStatus,
  SetMetadata,
} from '@nestjs/common';
import type { GrantResolver } from '../../../access/grant-resolver';
import { ACCESS } from '../../../constants/tokens';
import { errorBody, isAppError } from '../../../errors';
import {
  AUTH_CONNECTION_GRANT_SINK,
  AUTH_OPTIONS,
  OAUTH_STATE_STORE,
  STRATEGY_REGISTRY,
} from '../auth.tokens';
import type { AuthModuleOptions } from '../auth.module';
import type { IOAuthStateStore } from '../protocols/oauth-state-store';
import type { ProviderStrategyRegistry } from '../protocols/provider-strategy';
import type { IConnectionGrantSink } from '../protocols/connection-store';
import { Public } from '../../../nest-signed-in.guard';
import { oauthCallbackUrl } from '../runtime/oauth-callback-url';
import { closeConnect, openConnect, type ConnectPorts } from '../runtime/connect-account';

/**
 * Minimal response surface used by the controller — typed loosely so we
 * don't pull a hard dep on `express` or `fastify`. Both popular HTTP
 * adapters expose `redirect(status, url)` and `header(name, value)`.
 */
interface BrowserResponse {
  redirect(statusCode: number, url: string): unknown;
  header(name: string, value: string): unknown;
  /** Express only. */
  append?(name: string, value: string): unknown;
}

/** The request surface both adapters share: Node's headers. */
interface BrowserRequest {
  headers: { cookie?: string };
}

/**
 * Adds a cookie to the answer, and keeps the ones the app has already put there: Express's `header` would replace
 * them, so its `append` is used; Fastify has no `append`, and its `header` adds a `set-cookie`.
 */
function addCookie(res: BrowserResponse, line: string): void {
  if (res.append) res.append('Set-Cookie', line);
  else res.header('Set-Cookie', line);
}

/** Answers an application error with the status and body it carries. */
function asHttpException(err: unknown): never {
  if (isAppError(err)) throw new HttpException(errorBody(err), err.status, { cause: err });
  throw err;
}

// A browser opens these two and is sent on, so no client calls them, and the API document leaves them out. The key is
// `@ApiExcludeController()`'s own: importing it would make `@nestjs/swagger` a must for every app with auth.
@SetMetadata('swagger/apiExcludeController', [true])
@Controller('auth')
export class AuthController {
  constructor(
    @Inject(STRATEGY_REGISTRY)
    private readonly registry: ProviderStrategyRegistry,
    @Inject(OAUTH_STATE_STORE)
    private readonly stateStore: IOAuthStateStore,
    @Inject(AUTH_CONNECTION_GRANT_SINK)
    private readonly grantSink: IConnectionGrantSink,
    @Inject(AUTH_OPTIONS)
    private readonly options: AuthModuleOptions,
    @Inject(ACCESS)
    private readonly access: GrantResolver,
  ) {}

  @Get(':provider/connect')
  async connect(
    @Param('provider') provider: string,
    @Query('redirect') redirect: unknown,
    @Res() res: BrowserResponse,
  ): Promise<unknown> {
    const to = await openConnect(this.ports, { provider, redirect }, (line) => addCookie(res, line)).catch(asHttpException);
    return res.redirect(HttpStatus.FOUND, to);
  }

  // The provider redirects the browser here, and the app session may not come
  // with it, so this route bypasses the global AuthenticatedGuard (ADR-043 §2:
  // self-lockout ship-blocker). It is not open: `state` says whose connect this
  // is, and the browser must hold the key `connect` gave it (AUTH-1).
  // `connect` deliberately stays guarded: starting a connect flow requires an
  // already-authenticated user.
  @Public()
  @Get(':provider/callback')
  async callback(
    @Param('provider') provider: string,
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Req() req: BrowserRequest,
    @Res() res: BrowserResponse,
  ): Promise<unknown> {
    const to = await closeConnect(
      this.ports,
      { provider, code, state, cookies: req.headers.cookie },
      (line) => addCookie(res, line),
    ).catch(asHttpException);
    return res.redirect(HttpStatus.FOUND, to);
  }

  /** What the two routes work with (`runtime/connect-account.ts`), from this app's providers. */
  private get ports(): ConnectPorts {
    return {
      strategies: this.registry,
      oauthState: this.stateStore,
      grantSink: this.grantSink,
      access: this.access,
      callbackUrl: (provider) => {
        const base = this.options.redirectUriBase;
        if (!base) {
          throw new Error(
            `AuthModule.forRoot: redirectUriBase is required when AuthController is enabled`,
          );
        }
        return oauthCallbackUrl(base, provider);
      },
    };
  }
}
