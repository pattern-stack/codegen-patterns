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
 * signed in by then, before the provider is called. The check is `../runtime/oauth-connect.ts`; this file only
 * puts its cookies on the response.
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
} from '@nestjs/common';
import type { GrantResolver } from '../../../access/grant-resolver';
import { namesNobody, namesUser, requireRequester } from '../../../base-classes/tenant-context';
import { ACCESS } from '../../../constants/tokens';
import { errorBody, isAppError } from '../../../errors';
import { nobodySignedIn, personRequired } from '../../../requester';
import {
  AUTH_CONNECTION_GRANT_SINK,
  AUTH_OPTIONS,
  OAUTH_STATE_STORE,
  STRATEGY_REGISTRY,
} from '../auth.tokens';
import type { AuthModuleOptions } from '../auth.module';
import type { IOAuthStateStore } from '../protocols/oauth-state-store';
import type {
  IProviderStrategy,
  ProviderStrategyRegistry,
} from '../protocols/provider-strategy';
import type { IConnectionGrantSink } from '../protocols/connection-store';
import { Public } from '../../../nest-signed-in.guard';
import { oauthCallbackUrl } from '../runtime/oauth-callback-url';
import {
  finishOAuthConnect,
  forgetOAuthConnect,
  startOAuthConnect,
} from '../runtime/oauth-connect';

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
    @Param('provider') slug: string,
    @Query('redirect') redirect: unknown,
    @Res() res: BrowserResponse,
  ): Promise<unknown> {
    const strategy = this.requireStrategy(slug);
    const callbackUrl = this.redirectUriFor(slug);
    // Never asked of the sign-in again: here it would run as the person, and one that looks a key up needs the app's reach.
    const requester = requireRequester('AuthController');
    if (!namesUser(requester)) return asHttpException(namesNobody(requester) ? nobodySignedIn() : personRequired());
    const { state, setCookie } = await startOAuthConnect(this.stateStore, {
      provider: slug,
      callbackUrl,
      userId: requester.userId,
      redirect,
    }).catch(asHttpException);
    addCookie(res, setCookie);
    return res.redirect(
      HttpStatus.FOUND,
      strategy.buildAuthorizeUrl({ state, redirectUri: callbackUrl }),
    );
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
    @Param('provider') slug: string,
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Req() req: BrowserRequest,
    @Res() res: BrowserResponse,
  ): Promise<unknown> {
    const strategy = this.requireStrategy(slug);
    const callbackUrl = this.redirectUriFor(slug);
    // A repeated parameter arrives as an array, so both are read as what they must be.
    if (typeof state !== 'string' || !state) {
      throw new HttpException(
        `Missing 'state' query param`,
        HttpStatus.BAD_REQUEST,
      );
    }
    addCookie(res, forgetOAuthConnect({ callbackUrl, state }));
    // No code: the person said no at the provider, or somebody opened this by hand.
    if (typeof code !== 'string' || !code) {
      throw new HttpException(
        `Missing 'code' query param`,
        HttpStatus.BAD_REQUEST,
      );
    }
    const { userId, redirect, storeAs } = await finishOAuthConnect(this.stateStore, {
      provider: slug,
      callbackUrl,
      state,
      cookies: req.headers.cookie,
    }).catch(asHttpException);
    const tokens = await strategy.exchangeCodeForTokens({
      code,
      redirectUri: callbackUrl,
    });
    // A connection is written as somebody (USER-1): whoever started the connect, with what their roles grant, signed in when
    // they come back or not.
    await this.access.runAs(storeAs, () =>
      this.grantSink.createOrUpdateFromOAuthGrant({
        userId,
        provider: slug,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        externalAccountId: tokens.externalAccountId,
        providerMetadata: tokens.providerMetadata,
      }),
    );
    return res.redirect(
      HttpStatus.FOUND,
      redirect ?? `/settings/connections?connected=${encodeURIComponent(slug)}`,
    );
  }

  private requireStrategy(slug: string): IProviderStrategy {
    const strategy = this.registry.get(slug);
    if (!strategy) {
      throw new HttpException(
        `Unknown provider '${slug}'`,
        HttpStatus.NOT_FOUND,
      );
    }
    return strategy;
  }

  private redirectUriFor(slug: string): string {
    const base = this.options.redirectUriBase;
    if (!base) {
      throw new Error(
        `AuthModule.forRoot: redirectUriBase is required when AuthController is enabled`,
      );
    }
    return oauthCallbackUrl(base, slug);
  }
}
