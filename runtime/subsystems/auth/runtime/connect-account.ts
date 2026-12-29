/**
 * Connecting an outside account: what the two OAuth routes do, once for every HTTP target (AUTH-2, `docs/specs/AUTH-2.md`).
 *
 * `openConnect` answers `GET /auth/:provider/connect`, `closeConnect` answers `GET /auth/:provider/callback`. Both return the address to send
 * the browser to. A route reads the request, puts each cookie it is handed on its answer, and redirects. The order here is part of what
 * AUTH-1 refuses, so no route has an order of its own.
 *
 * Framework-free. A caller's mistake is an application error (`runtime/errors.ts`), which each target answers as it answers any other.
 */
import type { GrantResolver } from '../../../access/grant-resolver';
import { namesNobody, namesUser, requireRequester } from '../../../base-classes/tenant-context';
import { BadRequestError, NotFoundError } from '../../../errors';
import { nobodySignedIn, personRequired } from '../../../requester';
import type { IConnectionGrantSink } from '../protocols/connection-store';
import type { IOAuthStateStore } from '../protocols/oauth-state-store';
import type { IProviderStrategy } from '../protocols/provider-strategy';
import { finishOAuthConnect, forgetOAuthConnect, startOAuthConnect } from './oauth-connect';

/** The part of a provider's strategy a connect needs: its consent page, and the exchange of the code for tokens. */
export type ConnectStrategy = Pick<IProviderStrategy, 'buildAuthorizeUrl' | 'exchangeCodeForTokens'>;

export interface ConnectPorts {
  /** Each provider a person can connect, by its slug. */
  readonly strategies: ReadonlyMap<string, ConnectStrategy>;
  readonly oauthState: IOAuthStateStore;
  /** Where the account is saved. */
  readonly grantSink: IConnectionGrantSink;
  /** The app's access step: the account is saved as the person who started the connect, with what their roles grant. */
  readonly access: Pick<GrantResolver, 'runAs'>;
  /** Where a provider sends the browser back (`oauthCallbackUrl`). */
  callbackUrl(provider: string): string;
}

/** Puts one `Set-Cookie` line on the answer, whatever the answer turns out to be, beside the ones that are there. */
export type SetCookie = (line: string) => void;

/** Where to send the browser when a connect that named no `redirect` is done. */
const connectedPage = (provider: string): string => `/settings/connections?connected=${encodeURIComponent(provider)}`;

/**
 * Starts a connect for whoever is asking, and returns the provider's consent page. Refuses nobody (401), a key with a role and no person
 * (403), an unknown provider (404) and a `redirect` off this site (400), before anything is stored.
 */
export async function openConnect(
  ports: ConnectPorts,
  { provider, redirect }: { provider: string; redirect: unknown },
  setCookie: SetCookie,
): Promise<string> {
  const strategy = strategyOf(ports, provider);
  const callbackUrl = ports.callbackUrl(provider);
  // Never asked of the sign-in again: here it would run as the person, and one that looks a key up needs the app's reach.
  const requester = requireRequester('openConnect');
  if (!namesUser(requester)) throw namesNobody(requester) ? nobodySignedIn() : personRequired();
  const { state, setCookie: line } = await startOAuthConnect(ports.oauthState, { provider, callbackUrl, userId: requester.userId, redirect });
  setCookie(line);
  // As a URL parser writes it: a strategy may leave a space in it, and servers differ in what they make of one.
  return new URL(strategy.buildAuthorizeUrl({ state, redirectUri: callbackUrl })).href;
}

/**
 * Finishes a connect: checks the browser and the person (`finishOAuthConnect`), exchanges the code, saves the account as the starter, and
 * returns where they go next. The provider is not called for a callback that is refused. The connect's cookie goes whatever the answer, once the
 * provider is known and the request names a state.
 *
 * The route is open, because the app's session may not come back with the browser. But somebody must have asked who is there: with no
 * requester at all another person's callback would look like nobody's and pass, so that is a crash.
 */
export async function closeConnect(
  ports: ConnectPorts,
  { provider, code, state, cookies }: { provider: string; code: unknown; state: unknown; cookies: string | undefined },
  setCookie: SetCookie,
): Promise<string> {
  requireRequester('closeConnect');
  const strategy = strategyOf(ports, provider);
  const callbackUrl = ports.callbackUrl(provider);
  // A repeated parameter arrives as an array, so both are read as what they must be.
  if (typeof state !== 'string' || !state) throw new BadRequestError("Missing 'state' query param");
  setCookie(forgetOAuthConnect({ callbackUrl, state }));
  // No code: the person said no at the provider, or somebody opened this by hand.
  if (typeof code !== 'string' || !code) throw new BadRequestError("Missing 'code' query param");
  const { userId, redirect, storeAs } = await finishOAuthConnect(ports.oauthState, { provider, callbackUrl, state, cookies });
  const tokens = await strategy.exchangeCodeForTokens({ code, redirectUri: callbackUrl });
  // A connection is written as somebody (USER-1): whoever started the connect, signed in when they come back or not.
  await ports.access.runAs(storeAs, () =>
    ports.grantSink.createOrUpdateFromOAuthGrant({
      userId,
      provider,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scope: tokens.scope,
      externalAccountId: tokens.externalAccountId,
      providerMetadata: tokens.providerMetadata,
    }),
  );
  return redirect ?? connectedPage(provider);
}

function strategyOf({ strategies }: ConnectPorts, provider: string): ConnectStrategy {
  const strategy = strategies.get(provider);
  if (!strategy) throw new NotFoundError(`Unknown provider '${provider}'`);
  return strategy;
}
